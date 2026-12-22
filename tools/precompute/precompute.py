"""Stage 0 precompute (run once per dataset update, zero LLM tokens).

Builds precompute.json: role/synergy tags for every card, trophy-deck
templates per archetype, and format context (premium removal, signposts).
The per-review packet generator reads only this file plus the decklist.
"""
import json, os, re, statistics
from pathlib import Path
import pandas as pd
BASICS = {"Plains": "W", "Island": "U", "Swamp": "B", "Mountain": "R", "Forest": "G"}

# 入力: 17Lands公開データセットの加工済みparquet群（DATASET_DIR）
# キャッシュ: Scryfall Tagger / セット情報（CACHE_DIR、無ければ空として扱う）
# 出力: precompute.json（OUT_PATH、既定は client/src/assets/precompute.json）
BASE = Path(os.environ.get("DATASET_DIR", "data/processed/TRK_PremierDraftCombined"))
CACHE = Path(os.environ.get("CACHE_DIR", "cache"))
OUT = Path(os.environ.get(
    "OUT_PATH",
    str(Path(__file__).resolve().parents[2] / "client/src/assets/precompute.json"),
))

TAGGER = {}
_tagger_path = CACHE / "trk_tagger_tags.json"
if _tagger_path.exists():
    TAGGER = {k: set(v) for k, v in json.loads(_tagger_path.read_text()).items()}

ROLE_OVERRIDES = {
    "Perils of the Past": ["trick"],
    "Dathon and Picard at El-Adrel": ["trick"],
    "Captain's Tutelage": ["aura_trick"],
    "I'm a Doctor, Not a . . .": ["trick"],
    "Common Goal": ["bite"],
    "Dahar Master": ["removal_conditional"],
    "U.S.S. Excelsior, Cutting Edge": ["removal_conditional"],
}

def role_tags(name, row):
    """Taggerで何も付かない場合のオラクルテキスト・ヒューリスティック。"""
    if name in ROLE_OVERRIDES:
        return ROLE_OVERRIDES[name]
    txt = str(row.get("oracle_text_en") or "")
    tags = []
    if re.search(r"(destroy|exile) target (creature|permanent|nonland permanent)", txt, re.I):
        tags.append("removal")
    if re.search(r"when .* dies.*deals \d+ damage", txt, re.I | re.S):
        tags.append("death_ping")
    elif re.search(r"deals \d+ damage to (any target|target creature)", txt, re.I):
        tags.append("removal")
    if re.search(r"deal damage equal to (its|their) power to target creature", txt, re.I):
        tags.append("bite")
    if re.search(r"target creature gets \+\d+/\+\d+.*until end of turn", txt, re.I) and "Instant" in str(row.get("type_line_en")):
        tags.append("trick")
    if "Aura" in str(row.get("type_line_en")) and "Enchant creature" in txt:
        tags.append("aura_trick")
    return tags


COND_RE = re.compile(r"tapped|attacking|blocking|with power|with toughness|with mana value|unless|discard|sacrifice a|equal to", re.I)

def merged_roles(name, row):
    """Role tags: Scryfall Tagger primary, oracle-text heuristics as supplement."""
    txt = str(row.get("oracle_text_en") or "")
    T = TAGGER.get(name, set())
    roles = []
    death_ping = bool(re.search(r"when .* dies, .* deals \d+ damage", txt, re.I))
    creature_removal = bool(T & {"removal-creature", "sweeper", "removal-sacrifice"}) and not death_ping
    if creature_removal:
        conditional = bool(T & {"removal-fight", "one-sided-fight", "removal-toughness", "removal-sacrifice"}) \
            or bool(COND_RE.search(txt)) or "modal" in T
        roles.append("removal_conditional" if conditional else "removal")
    if T & {"removal-artifact", "removal-enchantment"}:
        # 非クリーチャー除去は通常の除去枚数に含めず、別roleで保持する
        roles.append("removal_noncreature")
    if T & {"one-sided-fight", "removal-fight"}:
        roles.append("bite")
    if "combat-trick" in T:
        roles.append("aura_trick" if "Aura" in str(row.get("type_line_en") or "") else "trick")
    if any(s.startswith("counterspell") for s in T):
        roles.append("counterspell")
    if T & {"bounce", "removal-bounce"}:
        roles.append("bounce")
    if T & {"draw", "pure-draw", "cantrip", "impulsive-draw", "long-term-impulsive-draw", "burst-draw"}:
        roles.append("draw")
    if T & {"ramp", "land-ramp", "multi-land-ramp", "mana-rock", "mana-dork", "mana-producer"}:
        roles.append("ramp")
    if death_ping:
        roles.append("death_ping")
    if not roles:  # fallback to text heuristics when Tagger has nothing functional
        roles = role_tags(name, row)
    return roles

def synergy_tags(name, row):
    txt = str(row.get("oracle_text_en") or "")
    kw = str(row.get("keywords") or "")
    T = TAGGER.get(name, set())
    tags = []
    if "landfall" in T or "Landfall" in kw or "Landfall —" in txt:
        tags.append("landfall_payoff")
    if re.search(r"search your library for a .*land|land token|put .*land.*onto the battlefield", txt, re.I) \
       or T & {"land-ramp", "multi-land-ramp"}:
        tags.append("landfall_enabler")
    if T & {"gains-p1-p1-counters", "gives-p1-p1-counters", "gives-p1-p1-counters-to-all",
            "repeatable-p1-p1-counters", "counters-matter", "p1-p1-counters-matter"} or "+1/+1 counter" in txt:
        tags.append("counter")
    if T & {"leaves-graveyard-trigger", "leaving-graveyard-matters"} or re.search(r"leaves (your|the) graveyard", txt, re.I):
        tags.append("graveyard_leave_payoff")
    if T & {"repeatable-token-generator", "repeatable-creature-tokens", "repeatable-artifact-tokens",
            "repeatable-land-tokens", "repeatable-noncreature-tokens", "temporary-token"} \
       or re.search(r"create .*token", txt, re.I):
        tags.append("token_maker")
    if "sacrifice-outlet" in T:
        tags.append("sacrifice_outlet")
    if "recursion" in T:
        tags.append("recursion")
    if "Flying" in kw:
        tags.append("flying")
    if "Reach" in kw:
        tags.append("reach")
    if "Trample" in kw:
        tags.append("trample")
    if "Menace" in kw:
        tags.append("menace")
    return tags

def main():
    cards = pd.read_parquet(BASE / "cards.parquet")
    ratings = pd.read_parquet(BASE / "card_ratings.parquet")
    color = pd.read_parquet(BASE / "color_ratings.parquet")
    trophy = pd.read_parquet(BASE / "trophy_decks.parquet")
    meta = json.loads((BASE / "meta.json").read_text())
    arch = pd.read_parquet(BASE / "archetype_ratings.parquet")
    arch_gih = {}
    for _, r in arch[arch.archetype.str.len() == 2].iterrows():
        if r["gih_n"] >= 300:
            arch_gih.setdefault(r["name"], {})[r["archetype"]] = round(float(r["gih_wr"]), 4)
    df = cards.merge(ratings, on="name", how="left")
    idx = df.set_index("name")

    # P/T from cached Scryfall set fetch (Stage 0 cache; no per-review access)
    pt_cache = CACHE / "scryfall_trk_en.json"
    pt_by_oracle = {}
    if pt_cache.exists():
        for c in json.loads(pt_cache.read_text()):
            face = (c.get("card_faces") or [c])[0]
            pt_by_oracle[c.get("oracle_id")] = {
                "power": face.get("power"), "toughness": face.get("toughness"),
                "layout": c.get("layout"),
            }
    def pt_int(v):
        try:
            return int(v)
        except (TypeError, ValueError):
            return None

    card_info = {}
    for name, r in idx.iterrows():
        card_info[name] = {
            "name_ja": None if pd.isna(r["name_ja"]) else r["name_ja"],
            "cost": None if pd.isna(r["mana_cost"]) else r["mana_cost"],
            "cmc": None if pd.isna(r["cmc"]) else int(r["cmc"]),
            "colors": "" if pd.isna(r["colors"]) else r["colors"],
            "identity": "" if pd.isna(r.get("color_identity")) else str(r["color_identity"]),
            "rarity": r["rarity"],
            "type": r["type_line_en"],
            "creature": "Creature" in str(r["type_line_en"]),
            "spacecraft": "Spacecraft" in str(r["type_line_en"]) or "Vehicle" in str(r["type_line_en"]),
            "land": "Land" in str(r["type_line_en"]),
            "produced_mana": "" if pd.isna(r.get("produced_mana")) else str(r["produced_mana"]),
            "roles": merged_roles(name, r),
            "synergy": synergy_tags(name, r),
            "tagger": sorted(TAGGER.get(name, [])),
            "gih": None if pd.isna(r["gih_wr"]) else round(float(r["gih_wr"]), 4),
            "gih_n": int(r["gih_n"]) if pd.notna(r["gih_n"]) else 0,
            "iih": None if pd.isna(r["iih_pp"]) else round(float(r["iih_pp"]), 1),
            "arch_gih": arch_gih.get(name, {}),
            "power_int": pt_int(pt_by_oracle.get(r.get("oracle_id"), {}).get("power")),
            "toughness_int": pt_int(pt_by_oracle.get(r.get("oracle_id"), {}).get("toughness")),
            "evasion": bool(set(str(r.get("keywords") or "").split(", ")) & {"Flying", "Menace", "Trample"})
                       or "can't be blocked" in str(r.get("oracle_text_en") or "")
                       or ("evasion" in TAGGER.get(name, set()) and "Creature" in str(r.get("type_line_en") or "")),
        }

    def deck_metrics(deck: dict, arch: str | None = None):
        creatures = removal = tricks = dependent = lands = two_drop_creatures = 0
        early_creatures = evasion = early_power_ge3 = 0
        gih_sum = gih_w = 0.0
        for name, n in deck.items():
            if name in BASICS:
                lands += n; continue
            info = card_info.get(name)
            if info is None:
                continue
            if info["land"]:
                lands += n; continue
            if info["creature"]:
                creatures += n
                if info["cmc"] == 2:
                    two_drop_creatures += n
                if info["cmc"] is not None and info["cmc"] <= 3:
                    early_creatures += n
                    if info["power_int"] is not None and info["power_int"] >= 3:
                        early_power_ge3 += n
                if info["evasion"]:
                    evasion += n
            roles = set(info["roles"])
            if roles & {"removal", "removal_conditional", "bite"}:
                removal += n
            if roles & {"trick", "aura_trick"}:
                tricks += n
            if roles & {"trick", "aura_trick", "bite"} and not info["creature"]:
                dependent += n
            if info["gih"] is not None:
                gih_sum += info["gih"] * n; gih_w += n
        return {
            "creatures": creatures, "removal": removal, "tricks": tricks,
            "dependent": dependent, "lands": lands,
            "two_drop_creatures": two_drop_creatures,
            "early_creatures": early_creatures, "evasion": evasion,
            "early_power_ge3": early_power_ge3,
            "avg_gih": round(gih_sum / gih_w, 4) if gih_w else None,
        }

    templates = {}
    inclusion = {}
    for arch, grp in trophy.groupby("archetype"):
        if len(arch) != 2 or len(grp) < 30:
            continue
        ms = [deck_metrics(json.loads(d), arch) for d in grp["deck_json"]]
        templates[arch] = {
            "n": len(grp),
            **{k: round(statistics.median([m[k] for m in ms if m[k] is not None]), 2)
               for k in ["creatures", "removal", "tricks", "dependent", "lands", "two_drop_creatures", "early_creatures", "evasion", "early_power_ge3", "avg_gih"]},
        }
        counts = {}
        for d in grp["deck_json"]:
            for nm in json.loads(d):
                if nm not in BASICS and nm in card_info and not card_info[nm]["land"]:
                    counts[nm] = counts.get(nm, 0) + 1
        inclusion[arch] = {nm: round(cnt / len(grp), 3) for nm, cnt in counts.items()}

    premium_removal = {}
    for c in "WUBRG":
        cand = [(n, i) for n, i in card_info.items()
                if set(i["roles"]) & {"removal", "removal_conditional", "bite"}
                and i["rarity"] in ("common", "uncommon")
                and c in i["colors"] and i["gih"] is not None and i["gih_n"] >= 1000]
        cand.sort(key=lambda x: -x[1]["gih"])
        premium_removal[c] = [{"name": n, "gih": i["gih"]} for n, i in cand[:4]]

    signposts = {}
    for pair in templates:
        sp = [n for n, i in card_info.items()
              if i["rarity"] == "uncommon" and "".join(sorted(i["colors"], key="WUBRG".index)) == pair]
        signposts[pair] = sp

    archetype_wr = {r["archetype"]: {"wr": round(float(r["wr"]), 4), "games": int(r["games"])}
                    for _, r in color.iterrows() if len(str(r["archetype"])) == 2}
    pool = df[df.gih_n >= 1000]

    out = {
        "dataset": "TRK_PremierDraftCombined",
        "catalog": meta.get("catalog_last_updated"),
        "format_mean_gih": round(float(pool.gih_wr.mean()), 4),
        "cards": card_info,
        "templates": templates,
        "inclusion": inclusion,
        "premium_removal": premium_removal,
        "signposts": signposts,
        "archetype_wr": archetype_wr,
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1))
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes)")
    print("templates:", json.dumps(templates, indent=1)[:1200])
    print("premium removal R:", premium_removal["R"], " G:", premium_removal["G"])
    print("signposts RG:", signposts.get("RG"))

if __name__ == "__main__":
    main()
