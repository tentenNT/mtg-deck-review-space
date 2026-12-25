// analysis.ts の回帰テスト（Issue #3 / #5 / #6）。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import { analyze, analyzePicks, buildPacket, castDemandOf, castableOf, createLatestRequestGuard, demandColorsOf, dispName, jaName, manaFlags, manaRequirementsOf } from "./analysis";

const SAMPLE_PICKLOG = `P1P1 取: Munitions Enthusiast
流: Sela, Tal Shiar Paradox、Conquest Mission、Organic Avulsion Unit、Combadge、Shuttle Ace、Humpback Whales、Obsidian Order Operative、Stray from History、Planetary Bombardment、Reckless Impulse、Astute Terraformer、I'm a Doctor, Not a . . .、Risa
P1P2 取: Munitions Enthusiast
流: Command Subadjunct、Jake Sisko, War Correspondent、Constable Odo、Dal R'El, Augment Orphan、Malfunctioning Holodeck、Cetacean Ops、Assault Drone、Cha'DIch Investigator、Reckless Impulse、First Contact、Photosynthetic Physician、Romulus
P1P3 取: David and Carol Marcus, Creators
流: Vengeance Mission、Gray and Adira, Forever Joined、Seven of Nine、Tactical Officer、Make It So、Cha'DIch Investigator、Tenacious Drone、Horta、Dathon and Picard at El-Adrel、I'm a Doctor, Not a . . .、Ferenginar
P1P4 取: Captain's Tutelage
流: Cloak and Phaser、Sickbay、Locutus, the One Who Speaks、Phlox, Unorthodox Doctor、Emergency Medical Hologram、Malfunctioning Holodeck、Humpback Whales、Open Communications、I'm a Doctor, Not a . . .、Island
P1P5 取: Cleveland Booker, Empath
流: Data, New Life、Targ Wrangler、Andromedan Automatons、Malfunctioning Holodeck、Suurok-Class Science Vessel、Battle-Scarred Survivalist、Genesis Effect、I'm a Doctor, Not a . . .、Vulcan
P1P6 取: Class-F Shuttlecraft
流: 70,000 Light-Years from Home、Command Decision、Pure Energy、Melkotian Adjudicator、Pattern Buffer Preservation、Tenacious Drone、Photosynthetic Physician、Plains
P1P7 取: U.S.S. Excelsior, Cutting Edge
流: Zefram Cochrane, Warp Pioneer、Organic Avulsion Unit、Tell Me What You See、DOT-7 Repair Squad、Cetacean Ops、Cloistered Telepath、Mountain
P1P8 取: Academy Instructor
流: Kirk, Commanding Officer、Emergency Holographic Crew、Humpback Whales、A Good Day to Die、Relentless Drednok、Forest
P1P9 取: Shuttle Ace
流: Conquest Mission、Combadge、Humpback Whales、Obsidian Order Operative、Stray from History
P1P10 取: Photosynthetic Physician
流: Constable Odo、Cetacean Ops、Cha'DIch Investigator、Romulus
P1P11 取: Dathon and Picard at El-Adrel
流: Vengeance Mission、Gray and Adira, Forever Joined、Cha'DIch Investigator
P1P12 取: I'm a Doctor, Not a . . .
流: Open Communications、Island
P1P13 取: I'm a Doctor, Not a . . .
流: Suurok-Class Science Vessel
P1P14 取: Plains
P2P1 取: Sacred Foundry
流: The City on the Edge of Forever、Ghost of Illyria、Storied Veteran、The Naked Time、Species 8472、Malfunctioning Holodeck、Pet Sehlat、Starfleet Spanner Jockey、Battle-Scarred Survivalist、Dahar Master、Common Goal、Warp Core、Earth, Sector 001
P2P2 取: Dal R'El, Augment Orphan
流: Test of Conviction、Gabriel Lorca, Mirror Menace、Warp Speed、Command Decision、DOT-7 Repair Squad、Make It So、Assault Drone、Cha'DIch Investigator、Horta、Dominion Supervisor、I'm a Doctor, Not a . . .、Andoria
P2P3 取: The Naked Time
流: Test of Conviction、Warp Speed、Federation Field Medic、Pure Energy、Cloistered Telepath、Federation Probe、Cha'DIch Investigator、He's Dead, Jim、Reckless Impulse、Dominion Assault Force、Plains
P2P4 取: Common Goal
流: Storied Veteran、Neelix, Moral Support、Pet Sehlat、Starfleet Spanner Jockey、Rogue Artificial Intelligence、Plasma Cascade、Reckless Impulse、Dathon and Picard at El-Adrel、Cybernetic Specialist、Qo'noS
P2P5 取: Starfleet Security
流: Organic Avulsion Unit、The Naked Time、Test of Courage、Lore, Positronic Provocateur、Cloistered Telepath、Automated Warfare System、Cha'DIch Investigator、Saurian Explorer、Swamp
P2P6 取: Dominion Assault Force
流: Exploratory Mission、Saru, Unthreatened、Andromedan Automatons、Marooned、Obsidian Order Operative、Starfleet Security、Cold-Blooded Crew、Bajor
P2P7 取: Una Chin-Riley, Number One
流: Shields Up!、Consider the Prime Directive、Cha'DIch Investigator、Obsidian Order Operative、Horta、Silicate Surveyor、Moopsy
P2P8 取: Sickbay
流: Conquest Mission、Red Alert!、Pet Sehlat、Cetacean Ops、Cha'DIch Investigator、Tricorder
P2P9 取: The Naked Time
流: Species 8472、Pet Sehlat、Starfleet Spanner Jockey、Battle-Scarred Survivalist、Warp Core
P2P10 取: I'm a Doctor, Not a . . .
流: Gabriel Lorca, Mirror Menace、Warp Speed、DOT-7 Repair Squad、Cha'DIch Investigator
P2P11 取: Federation Field Medic
流: Warp Speed、Pure Energy、Plains
P2P12 取: Cybernetic Specialist
流: Rogue Artificial Intelligence、Dathon and Picard at El-Adrel
P2P13 取: Cha'DIch Investigator
流: Swamp
P2P14 取: Obsidian Order Operative
P3P1 取: Saurian Explorer
流: General Chang, Cold Warrior、Test of Conviction、Hoshi Sato, Exolinguist、Those Old Scientists、Adversary by Algorithm、Zero, Incorporeal Sensate、Free Borg Revolutionaries、Humpback Whales、Starfleet Spanner Jockey、He's Dead, Jim、Captain's Tutelage、I'm a Doctor, Not a . . .、Mountain
P3P2 取: Dominion Supervisor
流: Brad Boimler, Eager Ensign、Vulcan Mind-Meld、Isolinear Processor、The Traveler、Andromedan Automatons、Tactical Officer、Emergency Holographic Crew、Open Communications、Pattern Buffer Preservation、Captain's Tutelage、Perils of the Past、Cardassia Prime
P3P3 取: Hologram Stalker
流: H.M.S. Bounty, Unlikely Timeship、Dominion Saboteur、Exploratory Mission、Set Phasers to . . .、Vexing Drone、Suurok-Class Science Vessel、Tenacious Drone、Genesis Effect、Dominion Assault Force、I'm a Doctor, Not a . . .、Island
P3P4 取: Dahar Master
流: Academy Instructor、Test of Courage、Spatial Anomaly、Andromedan Automatons、Pure Energy、Guidance Failure、Relentless Drednok、Captain's Tutelage、Dathon and Picard at El-Adrel、Mountain
P3P5 取: Dathon and Picard at El-Adrel
流: Una Chin-Riley, Number One、Anthropological Mission、The Naked Time、Pet Sehlat、Humpback Whales、Interstellar Effigy、Cha'DIch Investigator、Obsidian Order Operative、Andoria
P3P6 取: Starfleet Security
流: Support Mission、Free Borg Revolutionaries、Guidance Failure、Open Communications、Dominion Assault Force、Photosynthetic Physician、Warp Core、Risa
P3P7 取: Class-F Shuttlecraft
流: Zefram Cochrane, Warp Pioneer、Sickbay、Free Borg Revolutionaries、Set Phasers to . . .、Make It So、Dathon and Picard at El-Adrel、Vulcan
P3P8 取: Warp Speed
流: Emergency Medical Hologram、Free Borg Revolutionaries、Emergency Holographic Crew、Suus Mahna Practitioner、Stray from History、Island
P3P9 取: Test of Conviction
流: Those Old Scientists、Humpback Whales、Starfleet Spanner Jockey、I'm a Doctor, Not a . . .、Mountain
P3P10 取: Perils of the Past
流: Vulcan Mind-Meld、Tactical Officer、Emergency Holographic Crew、Open Communications
P3P11 取: Dominion Saboteur
流: Suurok-Class Science Vessel、I'm a Doctor, Not a . . .、Island
P3P12 取: Captain's Tutelage
流: Dathon and Picard at El-Adrel、Mountain
P3P13 取: Anthropological Mission
流: Obsidian Order Operative
P3P14 取: Photosynthetic Physician
`;

const SAMPLE_DECK = `Deck
1 Captain's Tutelage
1 Dahar Master
2 Munitions Enthusiast
1 The Naked Time
1 Perils of the Past
2 Starfleet Security
1 Common Goal
1 Dathon and Picard at El-Adrel
1 David and Carol Marcus, Creators
1 Dominion Assault Force
1 Dominion Supervisor
1 Hologram Stalker
2 I'm a Doctor, Not a . . .
2 Photosynthetic Physician
1 Saurian Explorer
1 Cleveland Booker, Empath
1 Dal R'El, Augment Orphan
1 Class-F Shuttlecraft
1 Cybernetic Specialist
9 Mountain
8 Forest

Sideboard
1 Federation Field Medic
1 Shuttle Ace
1 Test of Conviction
1 Una Chin-Riley, Number One
1 U.S.S. Excelsior, Cutting Edge
1 Anthropological Mission
1 Dominion Saboteur
1 Cha'DIch Investigator
1 Obsidian Order Operative
1 Academy Instructor
1 Captain's Tutelage
1 The Naked Time
1 Dathon and Picard at El-Adrel
1 I'm a Doctor, Not a . . .
1 Warp Speed
1 Class-F Shuttlecraft
1 Sickbay
1 Sacred Foundry
`;

describe("analyzePicks: 比較対象がないピックを数えない（#3）", () => {
  test("流したカードが空のピックは1位に加算されず、分母にも入らない", () => {
    const pk = analyzePicks(
      [
        "P1P1 取: Munitions Enthusiast",
        "流: Planetary Bombardment、Forest",
        "P1P14 取: Plains",
        "P2P13 取: Cha'DIch Investigator",
        "流: Swamp",
      ].join("\n"),
      "RG",
      false,
    );
    expect(pk.total).toBe(3);
    expect(pk.comparable).toBe(1);
    expect(pk.packTop).toBe(1);
    expect(pk.inColorComparable).toBe(1);
    expect(pk.inColorTop).toBe(1);
  });

  test("流したカードの一部だけ照合できないピックは比較不能になる", () => {
    const pk = analyzePicks(
      [
        "P1P1 取: Munitions Enthusiast",
        "流: Planetary Bombardment、Not A Real Card XYZ、Forest",
        "P1P2 取: Munitions Enthusiast",
        "流: Planetary Bombardment、Forest",
      ].join("\n"),
      "RG",
      false,
    );
    expect(pk.total).toBe(2);
    // 未照合を含むP1P1は比較集計から外れ、照合できたP1P2だけが対象になる。
    expect(pk.comparable).toBe(1);
    expect(pk.packTop).toBe(1);
    expect(pk.inColorComparable).toBe(1);
    expect(pk.inColorTop).toBe(1);
  });

  test("未照合を含むピックは流した自色除去と旗立てにも反映されない", () => {
    const pk = analyzePicks(
      [
        "P1P1 取: Dominion Supervisor",
        "流: Plasma Cascade、Not A Real Card XYZ",
        "P1P2 取: Dominion Supervisor",
        "流: Plasma Cascade",
      ].join("\n"),
      "RG",
      false,
    );
    expect(pk.total).toBe(2);
    expect(pk.comparable).toBe(1);
    // 未照合を含むP1P1は除外され、照合できたP1P2だけが集計と旗立てに反映される。
    expect(pk.passedOwnRemoval.map((x) => x.label)).toEqual(["P1P2"]);
    expect(pk.passedOwnRemovalScenes).toBe(1);
    expect(pk.flags.map((f) => f.label)).toEqual(["P1P2"]);
  });

  test("サンプルドらフトの集計が比較可能ベースになる", () => {
    const pk = analyzePicks(SAMPLE_PICKLOG, "RG", true);
    expect(pk.total).toBe(42);
    expect(pk.comparable).toBe(38);
    expect(pk.packTop).toBe(15);
    expect(pk.inColorComparable).toBe(25);
    expect(pk.inColorTop).toBe(13);
    expect(pk.flags.length).toBe(6);
  });

  test("自色除去の提示場面が分母として数えられる", () => {
    const pk = analyzePicks(
      [
        "P1P1 取: Planetary Bombardment",
        "流: Munitions Enthusiast",
        "P1P2 取: Munitions Enthusiast",
        "流: Plasma Cascade",
        "P1P3 取: Dominion Supervisor",
        "流: Plasma Cascade、Not A Real Card XYZ",
      ].join("\n"),
      "RG",
      true,
    );
    // 未照合を含むP1P3は提示の集計からも外れる。
    expect(pk.removalOfferScenes).toBe(2);
    expect(pk.removalTakenScenes).toBe(1);
    expect(pk.passedOwnRemovalScenes).toBe(1);
  });

  test("サンプルドらフトでは除去の提示自体が少ないことが数値で出る", () => {
    const pk = analyzePicks(SAMPLE_PICKLOG, "RG", true);
    expect(pk.removalOfferScenes).toBe(3);
    expect(pk.removalTakenScenes).toBe(1);
    expect(pk.passedOwnRemovalScenes).toBe(3);
    expect(pk.passedOwnRemoval.map((x) => x.label)).toEqual(["P1P1", "P2P1", "P2P4"]);
    const packet = buildPacket(analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG));
    expect(packet).toContain("提示 3場面（取った1・流した3）");
  });
});

describe("analyze: 未照合カードがある場合の確率計算（#6）", () => {
  test("未照合があると pOpen は null になり、枚数が分けて数えられる", () => {
    const a = analyze(
      ["Deck", "1 Munitions Enthusiast", "1 Not A Real Card XYZ", "9 Mountain", "8 Forest"].join("\n"),
      "",
      "",
    );
    expect(a.missingCount).toBe(1);
    expect(a.deckSize).toBe(18);
    expect(a.declaredSize).toBe(19);
    expect(a.pOpen).toBeNull();
    expect(buildPacket(a)).toContain("照合不可のため算出不可");
  });

  test("未照合がないサンプルデッキでは既存の確率が維持される", () => {
    const a = analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG);
    expect(a.missingCount).toBe(0);
    expect(a.deckSize).toBe(40);
    expect(a.pOpen).not.toBeNull();
    expect(Math.round((a.pOpen as number) * 1000) / 10).toBe(44.8);
  });

  test("サンプルの判定パケットは5,000文字以内で新しい集計表記を含む", () => {
    const packet = buildPacket(analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG));
    expect(packet.length).toBeLessThanOrEqual(5000);
    expect(packet).toContain("パック内GIH1位 15/38");
    expect(packet).toContain("初手に2マナ生物がある確率 44.8%");
  });
});

describe("analyze: マナ源（#15）", () => {
  test("基本土地でない土地はproduced_manaでマナ源に数えられる（#15）", () => {
    const a = analyze(
      [
        "Deck",
        "1 Cetacean Ops",
        "1 Earth, Sector 001",
        "8 Island",
        "8 Forest",
      ].join("\n"),
      "",
      "",
    );
    expect(a.lands).toBe(17);
    expect(a.manaSources.U).toBe(9);
    expect(a.manaSources.G).toBe(9);
    expect(a.manaPips.U).toBeGreaterThan(0);
    const packet = buildPacket(a);
    expect(packet).toContain("マナ源（土地のproduced_mana込み）");
    expect(packet).toContain("U源9");
    expect(packet).toContain("G源9");
  });

  test("スプラッシュ色の源が少ない場合はフラグが立つ（#15）", () => {
    const a = analyze(
      ["Deck", "1 Planetary Bombardment", "1 Common Goal", "1 Earth, Sector 001", "9 Mountain", "8 Forest"].join("\n"),
      "",
      "",
    );
    // Earth, Sector 001はU/G源。青呪文は無いためスプラッシュ不足にはならない。
    expect(a.flags.some((f) => f.startsWith("スプラッシュ源不足"))).toBe(false);
    const b = analyze(
      ["Deck", "1 Cetacean Ops", "1 Planetary Bombardment", "9 Mountain", "8 Forest"].join("\n"),
      "",
      "",
    );
    expect(b.flags.some((f) => f.startsWith("マナ源なし: U"))).toBe(true);
  });

  test("ハイブリッドは必須ピップへ分配せず、片方の色源があれば警告しない（#15レビュー）", () => {
    // Constable Odo は {3}{W/U}{W/U}。
    const whiteOnly = analyze(["Deck", "1 Constable Odo", "17 Plains"].join("\n"), "", "");
    expect(whiteOnly.manaPips.U ?? 0).toBe(0);
    expect(whiteOnly.manaAltPips["W/U"]).toBe(2);
    expect(whiteOnly.flags.some((f) => f.includes("U源") || f.includes("青"))).toBe(false);
    const blueOnly = analyze(["Deck", "1 Constable Odo", "17 Island"].join("\n"), "", "");
    expect(blueOnly.manaPips.W ?? 0).toBe(0);
    expect(blueOnly.flags.some((f) => f.includes("W源"))).toBe(false);
    // どちらの色源も無い場合だけ不足として検出する。
    const neither = analyze(["Deck", "1 Constable Odo", "17 Mountain"].join("\n"), "", "");
    expect(neither.flags.some((f) => f.startsWith("マナ源なし: {W/U}"))).toBe(true);
  });

  test("ファイレクシアはライフで代替できるため必須の源不足にしない（#15レビュー）", () => {
    const req = manaRequirementsOf("{2}{W/P}");
    expect(req.required.W ?? 0).toBe(0);
    expect(req.alternative["W/P"]).toBe(1);
    expect(manaFlags("RG", {}, req.required, req.alternative)).toEqual([]);
  });

  test("タッチ色は表示カラーに小文字で添えられる（BGu）", () => {
    const a = analyze(
      [
        "Deck",
        "4 Assault Drone",
        "4 Common Goal",
        "1 Cetacean Ops",
        "8 Swamp",
        "8 Forest",
        "1 Island",
      ].join("\n"),
      "",
      "",
    );
    expect(a.pair).toBe("BG");
    expect(a.displayPair).toBe("BGu");
    expect(buildPacket(a)).toContain("# 判定パケット BGu");
  });

  test("3色目の呪文が4枚以上なら大文字で添えられる（UBG）", () => {
    const a = analyze(
      [
        "Deck",
        "4 Assault Drone",
        "4 Common Goal",
        "4 Cetacean Ops",
        "6 Swamp",
        "6 Forest",
        "5 Island",
      ].join("\n"),
      "",
      "",
    );
    expect(a.pair).toBe("UB");
    expect(a.displayPair).toBe("UBG");
  });

  test("混色カードの使う予定が無い色はタッチにならない", () => {
    const a = analyze(
      [
        "Deck",
        "4 Planetary Bombardment",
        "4 Common Goal",
        "2 Constable Odo",
        "8 Mountain",
        "8 Forest",
      ].join("\n"),
      "",
      "",
    );
    expect(a.pair).toBe("RG");
    expect(a.displayPair).toBe("RG");
  });

  test("混色は土地源の多い側の色として数える", () => {
    const a = analyze(
      ["Deck", "6 Common Goal", "2 Daniels, Temporal Agent", "10 Forest", "1 Swamp"].join(
        "\n",
      ),
      "",
      "",
    );
    expect(a.displayPair).toBe("G");
  });

  test("起動能力の色は専用土地がある場合だけタッチになる", () => {
    const base = [
      "Deck",
      "4 Common Goal",
      "4 70,000 Light-Years from Home",
      "1 Warp Speed",
      "8 Forest",
    ];
    const noIsland = analyze([...base, "8 Plains"].join("\n"), "", "");
    expect(noIsland.displayPair).toBe("WG");
    const withIsland = analyze([...base, "7 Plains", "1 Island"].join("\n"), "", "");
    expect(withIsland.displayPair).toBe("WGu");
  });

  test("タッチ色は最大ピップを土地源で賄えないと表示されない", () => {
    const a = analyze(
      [
        "Deck",
        "4 Assault Drone",
        "4 Common Goal",
        "1 Deep Space Scan",
        "8 Swamp",
        "8 Forest",
        "1 Island",
      ].join("\n"),
      "",
      "",
    );
    expect(a.displayPair).toBe("BG");
  });

  test("主色が1色だけならタッチは小文字のまま（統計ペア補完に引きずられない）", () => {
    const splash = analyze(
      ["Deck", "6 Common Goal", "2 Cetacean Ops", "10 Forest", "1 Island"].join("\n"),
      "",
      "",
    );
    expect(splash.displayPair).toBe("Gu");
    const noSource = analyze(
      ["Deck", "6 Common Goal", "1 Cetacean Ops", "11 Forest"].join("\n"),
      "",
      "",
    );
    expect(noSource.displayPair).toBe("G");
  });

  test("主色でも土地源でピップを賄えない色は無視される（公式ルール）", () => {
    const a = analyze(
      [
        "Deck",
        "4 Assault Drone",
        "4 Common Goal",
        "4 Cetacean Ops",
        "6 Swamp",
        "6 Forest",
      ].join("\n"),
      "",
      "",
    );
    expect(a.displayPair).toBe("BG");
  });

  test("唱えられない多色カードは部分タッチとして数えない", () => {
    const a = analyze(
      [
        "Deck",
        "4 Planetary Bombardment",
        "3 Common Goal",
        "1 All Good Things . . .",
        "8 Mountain",
        "8 Forest",
      ].join("\n"),
      "",
      "",
    );
    // All Good Things（{3}{G}{U}）は島が無く唱えられないため除外され、
    // 緑は3枚でタッチになる。
    expect(a.displayPair).toBe("Rg");
  });

  test("混色の同数時は必須カード数、それも同数ならWUBRG順で選ぶ", () => {
    const requiredDiff = analyze(
      [
        "Deck",
        "4 Assault Drone",
        "2 Daniels, Temporal Agent",
        "4 Swamp",
        "4 Forest",
      ].join("\n"),
      "",
      "",
    );
    expect(requiredDiff.displayPair).toBe("B");
    const fullTie = analyze(
      [
        "Deck",
        "4 Planetary Bombardment",
        "2 Daniels, Temporal Agent",
        "4 Mountain",
        "4 Swamp",
        "4 Forest",
      ].join("\n"),
      "",
      "",
    );
    expect(fullTie.displayPair).toBe("Rb");
  });

  test("複数の混色シンボルと複数の混色カードでも反対側はタッチにならない", () => {
    const a = analyze(
      [
        "Deck",
        "4 70,000 Light-Years from Home",
        "3 Constable Odo",
        "8 Plains",
        "2 Island",
      ].join("\n"),
      "",
      "",
    );
    expect(a.displayPair).toBe("W");
  });

  test("ファイレクシア／2色混成は色要求にならず、分割は唱えられる側だけ数える", () => {
    expect(castDemandOf("{2}{W/P}", "W", {}, {})).toEqual({});
    expect(castDemandOf("{2/W}", "W", {}, {})).toEqual({});
    expect(castDemandOf("{1}{R} // {2}{G}", "RG", { R: 1 }, {})).toEqual({
      R: 1,
    });
    expect(castDemandOf("{1}{R} // {2}{G}", "RG", {}, {})).toEqual({});
    // 唱えられない側の色はタイブレーク集計にも入らない。
    expect(demandColorsOf("{1}{R} // {2}{G}", { R: 1 })).toEqual(["R"]);
    expect(demandColorsOf("{1}{R} // {2}{G}", {})).toEqual([]);
    // 混色シンボル自身はタイブレーク集計に入らない。
    expect(demandColorsOf("{1}{G/U}{G/U}", { G: 4, U: 4 })).toEqual([]);
    // コスト欠損時のみ colors フォールバックを使う。
    expect(castDemandOf(null, "GU", {}, {})).toEqual({ G: 1, U: 1 });
    expect(castDemandOf("{3}", "", {}, {})).toEqual({});
  });

  test("必須カード数の差が混色の選択に一貫して効く", () => {
    const a = analyze(
      [
        "Deck",
        "3 Common Goal",
        "2 Cetacean Ops",
        "2 D'Vana Tendi, Optimistic Ensign",
        "4 Forest",
        "4 Island",
      ].join("\n"),
      "",
      "",
    );
    // 源同数。必須は緑3・青2なので混色は緑として数え、緑5・青2で Gu。
    expect(a.displayPair).toBe("Gu");
  });

  test("混色シンボルを両色に分けて支払えるカードは分類から消えない", () => {
    const a = analyze(
      [
        "Deck",
        "3 Common Goal",
        "1 D'Vana Tendi, Optimistic Ensign",
        "1 Forest",
        "1 Island",
        "8 Mountain",
      ].join("\n"),
      "",
      "",
    );
    // 混色2シンボルは緑1・青1で支払える。分類上は緑に数え、緑4枚で主色。
    expect(a.displayPair).toBe("G");
  });

  test("混色シンボル間で同じマナ源を重複して使えない", () => {
    expect(castableOf("{1}{G/U}{G/R}", { G: 1 })).toBe(false);
    expect(castableOf("{1}{G/U}{G/R}", { G: 2 })).toBe(true);
    expect(castableOf("{1}{G/U}{G/R}", { G: 1, U: 1 })).toBe(true);
    expect(castableOf("{1}{G/U}{G/U}", { G: 1, U: 1 })).toBe(true);
  });

  test("非クリーチャー除去は別枠で数え、通常の除去枚数に含めない（#23）", () => {
    const a = analyze(
      [
        "Deck",
        "2 Perils of the Past",
        "1 Kirk, Commanding Officer",
        "1 Test of Courage",
        "1 Hull Breach",
        "1 Marooned",
        "1 Munitions Enthusiast",
        "9 Mountain",
        "8 Forest",
      ].join("\n"),
      "",
      "",
    );
    expect(a.noncreatureRemoval).toBe(5);
    expect(a.removal).toBe(0);
    expect(a.tricks).toBe(2);
    const packet = buildPacket(a);
    expect(packet).toContain("非クリーチャー除去：5枚");
    expect(packet).toContain("removal_noncreature");
    // Munitions Enthusiast の death_ping は保持され、除去には数えない
    expect(packet).toContain("death_ping");
  });

  test("役割タグはTaggerのみ: Blastoneuronは除去に数えない（#37）", () => {
    const a = analyze(
      ["Deck", "1 Blastoneuron", "9 Swamp", "8 Forest"].join("\n"),
      "",
      "",
    );
    expect(a.removal).toBe(0);
    const line = buildPacket(a).split("\n").find((l) => l.includes("Blastoneuron"));
    expect(line).toBeDefined();
    expect(line).not.toContain("removal");
  });

  test("無色ピップ{C}は汎用マナと区別して源不足を検出する（#15レビュー）", () => {
    const req = manaRequirementsOf("{1}{C}");
    expect(req.required.C).toBe(1);
    expect(manaFlags("RG", {}, req.required, req.alternative).some((f) => f.startsWith("マナ源なし: C"))).toBe(true);
    expect(manaFlags("RG", { C: 4 }, req.required, req.alternative)).toEqual([]);
  });
});

describe("buildPacket: 文字数上限の最終保証（#5）", () => {
  test("上限に余裕があるケースでは省略が発生しない", () => {
    const packet = buildPacket(analyze(SAMPLE_DECK, "2勝3敗", ""));
    expect(packet.length).toBeLessThanOrEqual(5000);
    expect(packet).not.toContain("省略");
  });

  test("サンプルでは省略が発生せず、補助情報も残る", () => {
    // 上限5,000文字では、サンプル（ピック込み、完全版約3,920文字）の
    // 環境除去・サイドボード候補・スプラッシュ候補まで省略なく入る。
    const packet = buildPacket(analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG));
    expect(packet.length).toBeLessThanOrEqual(5000);
    expect(packet).not.toContain("文字数上限のため省略");
    expect(packet).toContain("## サイドボード候補");
    expect(packet).toContain("## 環境の除去");
    expect(packet).toContain("パック内GIH1位 15/38");
    expect(packet).toContain("自色内比較可能25");
    expect(packet).toContain("Hologram Stalker");
  });

  test("補助情報が膨らんでも上限内に収まり、カード行と集計が残る", () => {
    const a = analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG);
    a.premiumRemoval = [
      {
        color: "R",
        items: Array.from({ length: 60 }, (_, i) => ({ name: `Premium Removal ${i}`, gih: 0.6 })),
      },
    ];
    a.sideCandidates = Array.from({ length: 40 }, () => a.rows[0]!);
    const packet = buildPacket(a);
    expect(packet.length).toBeLessThanOrEqual(5000);
    expect(packet).toContain("省略");
    // 優先度の高い情報（カード行・ピック集計）は残る
    expect(packet).toContain("パック内GIH1位 15/38");
    expect(packet).toContain("Hologram Stalker");
  });

  test("削減対象を削り切っても超える入力では最終切り詰めで保証される", () => {
    const a = analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG);
    // カード行・定番・デッキ使用節を大量に膨らませ、段階削減だけでは収まらない形にする
    a.rows = Array.from({ length: 30 }, () => a.rows).flat();
    a.staples = Array.from({ length: 30 }, () => a.staples).flat();
    a.deckSection = Array.from({ length: 60 }, (_, i) => `デッキ使用の長い説明行 ${i} ${"あ".repeat(40)}`);
    const packet = buildPacket(a);
    expect(packet.length).toBeLessThanOrEqual(5000);
    expect(packet).toContain("フラグ:");
    expect(packet).toContain("省略");
  });

  test("1行自体が上限を超える入力でも上限内に収まる", () => {
    const a = analyze(SAMPLE_DECK, "2勝3敗", SAMPLE_PICKLOG);
    a.record = "勝".repeat(8000);
    const packet = buildPacket(a);
    expect(packet.length).toBeLessThanOrEqual(5000);
    expect(packet.endsWith("（文字数上限のため以下を省略）")).toBe(true);
  });
});

describe("判定リクエストの最新性ガード", () => {
  // App.tsx の onSuccess/onError と同じ反映判定を再現する。
  function makeScreen() {
    const guard = createLatestRequestGuard();
    const screen = { judgment: "", error: "" };
    const applySuccess = (seq: number, judgment: string) => {
      if (!guard.isCurrent(seq)) return;
      screen.judgment = judgment;
      screen.error = "";
    };
    const applyError = (seq: number, error: string) => {
      if (!guard.isCurrent(seq)) return;
      screen.error = error;
    };
    return { guard, screen, applySuccess, applyError };
  }

  test("デッキ切り替え後に古い判定が遅れて完了しても表示は上書きされない", () => {
    const { guard, screen, applySuccess } = makeScreen();
    const seqA = guard.begin(); // デッキAの判定開始
    const seqB = guard.begin(); // 完了前にデッキBへ切り替え、Bの判定開始
    applySuccess(seqB, "Bの判定"); // Bが先に完了
    applySuccess(seqA, "Aの判定"); // Aが遅れて完了
    expect(screen.judgment).toBe("Bの判定");
  });

  test("古いリクエストの失敗が新しい対象のエラー表示を上書きしない", () => {
    const { guard, screen, applySuccess, applyError } = makeScreen();
    const seqA = guard.begin();
    const seqB = guard.begin();
    applySuccess(seqB, "Bの判定");
    applyError(seqA, "Aの失敗");
    expect(screen.judgment).toBe("Bの判定");
    expect(screen.error).toBe("");
    // 最新リクエスト自身の失敗は表示される
    const seqC = guard.begin();
    applyError(seqC, "Cの失敗");
    expect(screen.error).toBe("Cの失敗");
  });

  test("デッキ変更（commitDeck相当のbegin＋結果クリア）後は変更前の判定が表示されない", () => {
    // App.tsx の commitDeck と同じ反映判定を再現する:
    // 変更時にガードを進めて判定結果を消し、遅れて完了した旧判定は捨てる。
    const { guard, screen, applySuccess } = makeScreen();
    const seqOld = guard.begin(); // 変更前のデッキで判定開始
    applySuccess(seqOld, "変更前の判定");
    expect(screen.judgment).toBe("変更前の判定");
    guard.begin(); // カードトグル／基本地形ステッパーでデッキ変更
    screen.judgment = "";
    screen.error = "";
    applySuccess(seqOld, "変更前の判定（遅延完了）");
    expect(screen.judgment).toBe("");
    // 判定中に変更した場合も、旧判定の完了は反映されない
    const seqInFlight = guard.begin();
    guard.begin(); // 判定中のデッキ変更
    applySuccess(seqInFlight, "変更前の判定");
    expect(screen.judgment).toBe("");
  });

  test("別ドラフト取得（invalidate）後は前の判定が完了しても反映されない", () => {
    const { guard, screen, applySuccess, applyError } = makeScreen();
    const seqOld = guard.begin(); // 前のドラフトの判定開始
    guard.invalidate(); // 別ドラフトの取得開始
    applySuccess(seqOld, "前のドラフトの判定");
    applyError(seqOld, "前のドラフトの失敗");
    expect(screen.judgment).toBe("");
    expect(screen.error).toBe("");
    const seqNew = guard.begin(); // 新しいドラフトの判定
    applySuccess(seqNew, "新しいドラフトの判定");
    expect(screen.judgment).toBe("新しいドラフトの判定");
  });
});

describe("日本語名の正規化引き当て", () => {
  test("省略記号の表記ゆれでも日本語名が出る", () => {
    // 事前計算データ側のキーは "Set Phasers to . . ." 形式
    expect(jaName("Set Phasers to . . .")).toBe("フェイザーを構えて......");
    expect(jaName("Set Phasers to...")).toBe("フェイザーを構えて......");
    expect(jaName("Set Phasers to…")).toBe("フェイザーを構えて......");
    expect(dispName("Set Phasers to...")).toContain("フェイザーを構えて......");
  });

  test("照合できない名前はそのまま返す", () => {
    expect(jaName("No Such Card")).toBe("No Such Card");
  });
});
