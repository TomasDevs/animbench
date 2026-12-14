# animbench — stav nástroje a metodická rozhodnutí

Stav k 7. 12. 2026. Jak nástroj používat, popisuje [návod](navod.md). Tento
dokument zaznamenává, **proč** je nástroj takový, jaký je: každé metodické
rozhodnutí spolu s měřením, které k němu vedlo. Slouží jako podklad pro
metodickou kapitolu práce.

---

## Stav

| oblast | stav |
|---|---|
| vydání | 0.2.2 na [npm](https://www.npmjs.com/package/animbench), značka `v0.2.2` a [release na GitHubu](https://github.com/TomasDevs/animbench/releases/tag/v0.2.2). Závěrečné měření na Macu proběhlo na 0.2.0, Windows na síti na 0.2.1, Windows na baterii na 0.2.2. Verze 0.2.1 přidává jen diagnostiku napájení pro Windows, volbu `requireLowPowerMode`, rozdělení skupin podle úsporného režimu a schématu napájení a opravu hlášky v `install-browser`. Verze 0.2.2 opravuje čtení Spořiče energie na Windows 11 25H2 a čte název schématu bez práv správce. Ani jedna samotné měření nemění |
| měření časování snímků | hotovo |
| univerzální režim (libovolná stránka) | hotovo, ověřeno na testovací stránce a na webu MDN |
| snímky na displeji z trace | hotovo: metriky `moved…`, negativní kontrola ověřena, režie záznamu změřena v animbench-lab (D10, bez měřitelného vlivu) |
| ořez na ustálené okno | hotovo |
| vytížení procesoru (CDP) | hotovo, režie ověřena |
| automatický záznam stroje a napájení | hotovo (macOS ověřen na stroji) |
| testy | 196; prvních 97 ověřených mutacemi |
| pilotní měření | hotovo — 429 běhů, bez CPU vzorkování |
| Android | hotovo, ověřeno na emulátoru — **čeká na skutečný telefon** |
| zařízení a napájení v CSV, slučování sad | hotovo |
| závěrečné měření | **probíhá** v animbench-lab. MacBook Air hotový na 0.2.0 (vestavěný displej 60 Hz): 1 430 běhů na síti, 0 zahozených, blok Lottie změřen znovu po opravě aplikace (D14), dále blok na baterii a s Režimem nízké spotřeby. Asus (Windows 11 25H2, displej 1920 × 1080 při 57,31 Hz) na síti na 0.2.1 (odchylka od D13, zhruba 1 320 běhů), bloky na baterii na 0.2.2. Android čeká na telefon |

---

## Metodická rozhodnutí a jejich doklady

### 1. Měří se ve viditelném okně

Bezhlavý Chromium vykresluje přes SwiftShader, softwarový rasterizér na
procesoru; ve viditelném okně jede vykreslování přes Metal na grafické kartě.
Výhoda kompozitoru, kterou práce zkoumá, by v bezhlavém režimu zmizela.

Nástroj před každou dávkou ověří, že kompozice i rasterizace běží na grafické
kartě, a jinak dávku nespustí. Stav čte přes DevTools protokol
(`SystemInfo.getInfo`), ne ze stránky `chrome://gpu`: ta se v bezhlavém režimu
ani na Androidu vůbec neotevře a její struktura se mění s verzemi prohlížeče.

Ke každému běhu se navíc zapisuje, které údaje DevTools protokolu daná
platforma poskytuje. Na Androidu například prohlížeč odpoví i na dotaz na CPU
čas procesů, jen u izolovaných procesů rendereru a grafiky hlásí vždy nulu;
nástroj takový údaj zapíše jako nedostupný, ne jako nulové vytížení.

### 2. Rozpočet snímku se odvozuje z naměřené frekvence

Stránka změří klidový rozestup snímků před během a rozpočet se odvodí z něj.
Praktický doklad: testovací sestava běžela v srpnu na 75 Hz (rozpočet 13,3 ms)
a v září po výměně monitoru na 60 Hz (16,7 ms). Nástroj změnu zachytil sám;
pevná hodnota 16,7 ms by srpnová data tiše zkreslila.

Snímek se počítá jako propadlý až nad 1,5násobkem rozpočtu, aby se mezi propady
nedostal běžný rozptyl razítek.

### 3. Nástroj měření spouští, stránka jen ohlašuje připravenost

Kontrakt obsahuje `__benchStart`. Stránka po postavení scény ohlásí
připravenost a čeká; měření spustí nástroj. Bez toho by stránka startovala sama
a do měřených dat by se míchala stavba scény — což se v aplikaci skutečně dělo,
dokud se start neoddělil.

### 4. Rozptyl mezi shodnými běhy je řádově menší než rozdíl mezi technikami

Rozhodovací bod před ostrým měřením. Dvacet běhů shodné kombinace na zátěžové
testovací stránce:

| metrika | variační koeficient |
|---|---|
| medián rozestupu snímků | 0,5 % |
| průměrná frekvence | 5,9 % |
| 1. percentil frekvence | 29,8 % |
| nejdelší snímek | 59,5 % |

Rozdíl mezi zatíženou a nezatíženou technikou dal Cohenovo d = 115. Metodika
obstála. Zároveň z tabulky plyne, že nejdelší snímek je jen doprovodný údaj —
rozhoduje o něm jediná odlehlá hodnota.

### 5. Metriky se počítají jen z ustáleného okna

Scény rozjíždějí prvky postupně (4 ms na prvek), takže zátěž během běhu roste,
drží se a zase klesá. Průměr přes celý běh míchá tři různé zátěže a skutečnou
zátěž podhodnocuje: u `css-transition` při 2000 prvcích vyšlo 20,8 FPS přes celý
běh, ale 12,4 FPS v ustáleném stavu.

Stránka proto ohlašuje hranice ustáleného okna (`steadyStateFromMs`,
`steadyStateToMs`) a metriky se počítají jen z něj. Surová razítka zůstávají
v datech celá.

Bez ořezu by se ztratilo i hlavní zjištění pilotu: podíl zdvojených rozestupů
u `css-transition` vyšel přes celý běh 20,3 %, v ustáleném okně 50,1 %. Náběh
půlení snímků rozmazal — proto ho srpnová ověřovací série nezachytila.

### 6. Percentily potřebují dost vzorků

Měřeno proti referenci z celého okna: 95. percentil rozestupů (`p5Fps`) se
ustálí kolem 75 vzorků, 99. percentil (`p1Fps`) až kolem 300 — při 50 vzorcích
se odchyloval až o 477 %. Nástroj na nedostatek vzorků upozorní už během dávky;
běh se nezahazuje, jen se příslušný percentil neinterpretuje.

### 7. Šířka okna 10 / 20 / 20 s a prodleva 15 s

Širší okno dává víc vzorků, ale u techniky na hranici výkonu zvyšuje rozptyl:
`css-transition` při 2000 prvcích měl variační koeficient 9,8 % s 10s oknem
a 30,3 % s 30s oknem. Rozptyl přitom sleduje **zátěž**, ne délku běhu — při
srovnatelném počtu vzorků vyšel 3,9 % u 800 prvků, 7,3 % u 1200 a 17,1 % u 1500.

Původní domněnka o tepelném škrcení se nepotvrdila: pořadí běhů a výkon spolu
nekorelují (Spearmanovo ρ = −0,21). Příčina vyššího rozptylu u dlouhých běhů
zůstává neurčená.

### 8. Složitost se nezvyšuje nad 2000 prvků

Nad 2000 prvků se při daném rozjíždění nikdy nehýbou všechny prvky současně —
při 4000 nejvýš 2500 — a pro percentily by bylo potřeba okno přes 80 s. Techniky
na stropu displeje se místo toho rozliší měřením na slabších zařízeních.

### 9. Medián se u techniky vynechávající snímky nepoužívá

U techniky, která půlí snímkovou frekvenci, nabývají rozestupy jen dvou hodnot
(16,7 a 33,3 ms) a medián mezi nimi přeskakuje: u `css-transition` při 2000
prvcích kolísal mezi běhy o ±7 ms. Spolehlivé jsou podíl dosažené frekvence
(`refreshRatio`) a podíl snímků nad rozpočtem.

### 10. Vytížení procesoru se vzorkuje po 1000 ms

Čítače času hlavního vlákna a procesů se čtou přes DevTools protokol; stránka
nespouští žádný kód navíc. Režie ověřena na `css-transition` při 2000 prvcích,
deset běhů na variantu, prokládaně:

| | vypnuto | 500 ms | 100 ms |
|---|---|---|---|
| `refreshRatio` | 0,668 | 0,662 | 0,653 |
| snímky nad rozpočtem | 48,5 % | 49,8 % | 51,8 % |

Při 500 ms bez průkazného rozdílu (95% interval režie [−0,026; +0,013]), při
100 ms průkazný posun. Režie tedy existuje a roste s hustotou. Hustší vzorkování
přitom přesnost nezvyšuje (vytížení 81,7 % při 500 ms, 81,2 % při 100 ms), protože
čítače jsou kumulativní. Proto 1000 ms; ve výchozím stavu je vzorkování vypnuté.

### 11. Stroj a napájení se zapisují automaticky

Ručně zadané popisky už jednou selhaly: data měřená na 60 Hz nesla popisek
„75Hz" z dřívější sestavy. Model, procesor, paměť a systém se proto zapisují
samy a napájení (síť či baterie a stav baterie) se čte před každým během a po
něm, mimo měřený úsek. Notebooky na baterii omezují výkon, takže napájení je
podmínka měření, ne detail stroje.

Stejně se zapisuje úsporný režim systému (macOS, Windows od 0.2.1, Android)
a na Windows od 0.2.1 i schéma a režim napájení, které se na síti a na baterii
liší. Obojí je součástí podmínky měření: běhy se zapnutým a vypnutým úsporným
režimem nebo pod jiným režimem napájení se nesdružují. Do verze 0.2.0 se
úsporný režim jen zapisoval a podmínku neodděloval, takže bloky s ním a bez
něj musely ležet v oddělených souborech, jak je animbench-lab měří. Volba
`requireLowPowerMode` dávku zastaví, když je režim v jiném stavu, než blok
vyžaduje, nebo když ho systém nehlásí.

Na Windows 11 25H2 vracel WinRT `PowerManager.EnergySaverStatus` hodnotu Off,
i když Spořič energie svítil jako zapnutý, a WMI `Win32_PowerPlan` bez práv
správce skončil chybou 0x80070668. Od 0.2.2 se proto spořič čte ze čtyř zdrojů
(WinRT, `GetSystemPowerStatus`, `GUID_ENERGY_SAVER_STATUS`, efektivní režim
napájení). Zapnutý je, když to hlásí kterýkoli z nich. Co řekl každý zdroj, se
zapisuje k běhu (`lowPowerModeSources`). Název schématu se čte přes
`PowerReadFriendlyName`. Skupiny se dělí podle GUID schématu, ne podle názvu,
takže běhy z 0.2.1 bez názvu a z 0.2.2 s názvem zůstávají v jedné skupině.

### 12. Univerzální režim vkládá sondu, která plní tentýž kontrakt

Nástroj měl od počátku měřit i stránky, které kontrakt nevystavují. Sonda se
proto vkládá do stránky před spuštěním jejího vlastního kódu (Playwright
`addInitScript`) a sama implementuje kontrakt pod vlastními klíči
(`__animbenchReady` atd.). Vše od odečtení výsledku dál, tedy kontrola,
pravidla zahození, záznam, metriky i souhrn, je pro oba režimy společné.
Univerzální režim tak nemá vlastní výpočetní cestu, která by se mohla od té
ověřené lišit.

Dílčí rozhodnutí:

- **Klidová frekvence z prázdné stránky.** Cizí stránka se může hýbat od
  prvního snímku a klidová smyčka puštěná souběžně s jejími animacemi by
  klidová nebyla. Měří se proto na prázdné stránce ve stejném okně těsně před
  během, stejným postupem jako v animbench-lab (medián rozestupů za sekundu,
  přichycení ke známé frekvenci do 10 %).
- **Prodleva po načtení.** Záznam začíná až `settleMs` po události `load`
  (výchozí 1 s), aby se do něj nepočítalo načítání písem a obrázků.
- **Pevná délka záznamu** místo ustáleného okna. Nástroj neví, jak stránka své
  animace rozjíždí.
- **Sonda je v kódu uložená jako text**, ne jako funkce. Playwright funkci
  převádí na text metodou `toString()` a esbuild (přes tsx i tsup) do ní
  přidává pomocnou funkci `__name`, která ve stránce neexistuje.
- **Oddělené seskupování.** Univerzální běhy mají jiný měřený úsek a jinak
  získanou klidovou frekvenci, proto se nikdy nesdružují s běhy s vestavěnou
  sondou. Navíc se seskupují i podle adresy stránky, protože dvě cizí stránky
  obvykle nemají žádné parametry, podle kterých by se rozlišily.

Ověření: testovací stránka s CSS animací bez kontraktu dala při 300 prvcích
60 snímků za sekundu a při 8000 prvcích 20. Sonda tedy propad zachytí. Stránka
MDN se změřila bez úprav. Pro měření v práci se používá režim s vestavěnou
sondou; univerzální režim rozšiřuje použitelnost nástroje.

### 13. Snímky kompozitoru se čtou z trace a skládají podle čísla snímku

Sonda počítá volání requestAnimationFrame v hlavním vlákně. Techniky, které
animaci předají kompozitoru, ale posouvají obraz i ve snímcích, kdy hlavní
vlákno nestihne (D10 v plánu měření animbench-lab: CSS přechody při 2000
prvcích, sonda 41 snímků za sekundu, displej 60). Nástroj proto s volbou
`traceFrames` nahrává během běhu trace a ukládá snímky, které vytvořil
kompozitor stránky.

- **Úsporný trace.** Jen kategorie `benchmark`,
  `disabled-by-default-devtools.timeline.frame` a `blink.user_timing`, zhruba
  40–55 MB za 24 s. Podrobný trace (navíc `cc`, `viz`, `devtools.timeline`)
  měl 130–580 MB a stránku zpomalil: CSS přechody klesly podle sondy
  ze 40 na 28 snímků za sekundu.
- **Sladění hodin.** Těsně před startem, ve stejném volání, se ve stránce
  nastaví `performance.mark`. Táž značka je v trace, takže se z ní spočítá
  posun obou hodin a pozná se i proces stránky. Snímky sondy pak leží
  v mediánu 0,04 ms od snímků kompozitoru.
- **Čtení po proudech.** Trace se po běhu čte po částech a ponechají se jen
  řádky se snímky, značkou a výměnami displeje. K běhu se ukládá asi 63 kB
  (viz rozhodnutí 14).

**Rozdvojené snímky.** Ke stejnému snímku displeje (číslu `frame_sequence`)
může trace obsahovat dva záznamy PipelineReporter: běžný a rozdvojený
(`FORKED`). Data ukazují:

| technika, 2000 prvků, 4 s | snímky | jen běžný záznam | běžný + rozdvojený |
|---|---:|---|---|
| css-keyframes | 239 | 201 × PRESENTED_ALL | 38 × NO_UPDATE_DESIRED + PRESENTED_ALL |
| waapi | 240 | 230 × PRESENTED_ALL | 10 × NO_UPDATE_DESIRED + PRESENTED_ALL |
| css-transition | 240 | 104 × PRESENTED_PARTIAL, 25 × DROPPED | 111 × PRESENTED_ALL + PRESENTED_PARTIAL |
| raf | 239 | 7 × PRESENTED_ALL | 231 × PRESENTED_ALL + PRESENTED_PARTIAL, 1 × PRESENTED_ALL + DROPPED |

Stav `STATE_NO_UPDATE_DESIRED` u CSS klíčových snímků a WAAPI tedy neznamená,
že se obraz nezměnil. V každém takovém snímku prezentoval rozdvojený záznam
téhož čísla. Rozdvojený záznam nese aktualizaci od kompozitoru a prezentuje
dřív (až o 83 ms) než běžný, který čeká na hlavní vlákno; když hlavní vlákno
pro daný snímek nic nedodá, skončí běžný záznam jako `NO_UPDATE_DESIRED`.
Vynechání rozdvojených záznamů by u CSS klíčových snímků vyřadilo 16 %
snímků, které na displej šly.

Proto se záznamy skládají podle čísla snímku (`frameOutcome`): snímek je
prezentovaný, když prezentoval kterýkoli z jeho záznamů; zahozený, když ho
některý zahodil a žádný neprezentoval; jinak bez aktualizace. Čas prezentace je
nejdřívější z obou.

Ověření proti výměnám celého displeje (`Graphics.Pipeline.DrawAndSwap`), které
na záznamech PipelineReporter nezávisí: počet prezentovaných snímků se
s počtem výměn shodoval přesně u všech čtyř technik, v podrobném trace
(239, 215, 240, 239 snímků za 4 s) i v úsporném trace z nástroje (480, 475,
480, 480 za 8 s). Výměny displeje se proto ukládají k běhu jako kontrola.

### 14. Plynulost na displeji se počítá ze snímků, které posunuly obraz

Prezentovaný snímek ještě neznamená, že se obraz pohnul. U techniky `raf` se
při přetíženém hlavním vlákně displej vymění i tehdy, když kompozitor nemá
nové polohy, a ukáže tentýž obraz. Pravidlo (`frameOutcome`), dohodnuté
s plánem měření animbench-lab před měřením:

- **posunul obraz:** některý záznam snímku je `PRESENTED_ALL`, nebo
  `PRESENTED_PARTIAL` s příznakem animace kompozitoru;
- **zastaralý:** prezentovaný, ale jen zčásti a bez animace kompozitoru;
- **zahozený:** některý záznam zahozen a žádný neprezentoval;
- **bez aktualizace:** jinak. V ustáleném okně se všechny prvky pohybují, takže
  snímek bez aktualizace znamená, že obraz stál.

Metriky `moved…` se počítají stejnými vzorci jako metriky sondy, z časů vsync
snímků, které obraz posunuly, v ustáleném okně. Ostatní snímky se projeví jako
delší rozestup a jejich počty se ukládají zvlášť. Čas vsync se bere místo času
prezentace, protože ten přidává zpoždění, které se mezi snímky liší. Stav
každého záznamu zůstává v surových datech, takže pravidlo jde později
přepočítat.

**Negativní kontrola**, procesor stránky zpomalený čtyřikrát přes DevTools
(`Emulation.setCPUThrottlingRate`), grid 2000 prvků, okno 8 s, jeden běh:

| technika | sonda | displej (`moved`) | snímky displeje | výměny displeje |
|---|---:|---:|---|---:|
| raf | 26,93 | 26,93 | 216 posunulo, 29 zastaralých, 246 zahozených | 215 |
| css-transition | 11,24 | 60,00 | 480 posunulo | 480 |
| css-keyframes | 21,92 | 60,01 | 480 posunulo | 480 |
| waapi | 26,11 | 60,00 | 480 posunulo | 480 |

Technika řízená skriptem ztratí snímky na displeji stejně jako v hlavním
vlákně, techniky kompozitoru drží frekvenci displeje. Zastaralé snímky raf
nevedly k výměně displeje (215 výměn proti 216 posunutým snímkům), takže je
správné je nepočítat. Bez zpomalení se počet posunutých snímků shodoval
s výměnami displeje u všech čtyř technik (480, 477, 480, 480 za 8 s).

**Úsporný zápis.** Stav a příznaky každého záznamu se ukládají jako jeden znak
na snímek, časy na mikrosekundy. Běh s 24 s záznamem má v NDJSON 63 kB místo
dřívějších asi 120 kB; plán měření animbench-lab tak zůstane hluboko pod
limitem GitHubu 50 MB na soubor.

**Režie záznamu.** `traceFrames: "both"` změří každou kombinaci se záznamem
i bez něj v jedné promíchané dávce, každou variantu s vlastním rozehřívacím
během. Běhy se záznamem a bez něj se nikdy nesdružují. Režii změřil blok
`d10-trace-overhead` v animbench-lab s pravidlem stanoveným předem v plánu
měření: záznam se smí používat bez úprav, pokud rozdíl `refreshRatio` sondy
mezi variantami leží celý v ±0,02.

| technika, 2000 prvků | rozdíl `refreshRatio` | 95% interval |
|---|---:|---|
| raf | 0,0000 | [0; 0] |
| css-transition | +0,0007 | [−0,0069; +0,0117] |

40 platných běhů, dávka `d325f35c`, animbench 0.2.0, Chromium 151.0.7922.34,
vestavěný displej MacBooku 60 Hz. Oba intervaly leží uvnitř ±0,02, úsporný
záznam tedy měření měřitelně neovlivňuje a používá se beze změny. Pro srovnání:
podrobný trace (rozhodnutí 13) zpomalil `css-transition` ze 40 na 28 snímků za
sekundu.

**Doklad z měření: chyba v měřené stránce, kterou sonda nevidí.** Blok Lottie
v animbench-lab dal podle sondy 60 snímků za sekundu (`refreshRatio` ≈ 1,0),
ale `movedRefreshRatio` jen 0,330 při 500 prvcích a 0,233 při 2000. Rozpis po
sekundách ukázal, že nejde o nižší frekvenci. Obraz se hýbal 60 snímky za
sekundu, pak se na 10–15 s úplně zastavil (snímky bez aktualizace, žádná
výměna displeje) a pak zase pokračoval:

| grid 500, sekunda běhu | 0–5 | 6 | 7–18 | 19 | 20–23 |
|---|---|---|---|---|---|
| snímky, které posunuly obraz | 60/s | 9 | 0 | 28 | 60/s |

Příčinou byl dokument Lottie v aplikaci: poloha vrstvy nesla jen posun
animace, bez výchozí polohy prvku. Všechny prvky tak ležely na sobě v rohu
plátna a v části cyklu z něj celé vyjely. Geometrie sedí přesně: u grid 500
vychází mezera 6,12–19,52 s, naměřeno 6,1–19,5 s; u grid 2000 vychází
10,8–26,3 s, naměřeno 10,9–26,3 s. Proto byl i počet posunutých snímků ve
všech deseti opakováních totožný. Po opravě (D14 v plánu měření animbench-lab,
dávka `103e5fec`, 60 platných běhů, 0 zahozených) mají všechny kombinace
nulový počet snímků bez aktualizace. Počet výměn displeje se shoduje
s posunutými snímky (grid 2000: 1192,8 proti 1193,0) a `movedRefreshRatio`
vychází 1,0 do 500 prvků a 0,994 při 2000. Kontrola všech bloků
v `data/final` žádnou podobnou chybu nenašla.

Sonda počítá volání requestAnimationFrame, ne změny obrazu, takže stránku, ve
které se nic nehýbe, ukáže jako plynulou. Počet snímků bez aktualizace
v ustáleném okně slouží proto i jako kontrola měřené stránky.

Zpomalení procesoru (`browser.cpuThrottlingRate`) slouží jen
k negativní kontrole a takové běhy se také sdružují zvlášť.

### 15. Verze nástroje i prohlížeče jsou připnuté a zapsané u každého běhu

Verze 0.1.0 deklarovala Playwright jako `^1.62.0`. Instalace z npm by tak
v prosinci 2026 vzala Playwright 1.65 a s ním jiné sestavení Chromia než klon
repozitáře se zámkem na 1.62.1. Od 0.2.0 je Playwright připnutý na přesnou
verzi, takže daná verze animbench měří vždy stejným prohlížečem. Každý běh
nese `toolVersion`; běh ze zdrojového kódu přes tsx ji označí příponou
`+source`, protože může obsahovat nevydané změny. Verze nástroje skupiny
neodděluje, aby vydání bez vlivu na měření nerozdělilo řadu, ale CSV uvádí
všechny verze, které skupinu měřily.

---

## Pilotní měření (září 2026)

429 běhů, žádný zahozený; MacBook Air M3, 60 Hz, sedm technik, tři scény,
deset opakování. **Pilot vznikl bez vzorkování procesoru a bez záznamu
napájení — závěrečné měření ho nahradí.**

Do 500 prvků jsou všechny techniky nerozeznatelné (`refreshRatio` 1,000). Při
2000 prvcích:

| technika | grid | composite |
|---|---|---|
| gsap | 1,000 | 0,999 |
| raf | 0,993 | 0,999 |
| waapi | 0,994 | 0,999 |
| css-keyframes | 0,999 | 0,997 |
| motion | 0,961 | 0,996 |
| **css-transition** | **0,619** | **0,581** |

Scroll-driven animace na scéně parallax drží 0,999 na všech složitostech.

**Hlavní zjištění:** dělicí čára nevede mezi CSS a JavaScriptem — knihovny GSAP
a Motion jedou stejně jako nativní `requestAnimationFrame` a `css-keyframes`
také. Propadá jediná technika, `css-transition`, a to pravidelným vynecháváním
každého druhého snímku (na scéně composite má 73 % rozestupů dvojnásobnou
délku, medián přesně 33,3 ms), ne postupným zpomalováním.

Ověřeno, že nejde o chybu adaptéru: zapisuje cílovou hodnotu jen pětkrát za běh.
Kontrolní srovnání ve stejné scéně se 2000 prvky: `css-transition` (8000
souběžných přechodů) 71 % zdvojených rozestupů, `css-keyframes` 3,7 %, Motion
3,0 % (přestože zapisuje styl každý snímek), WAAPI 0 %.

Orientační měření procesoru (dva běhy na kombinaci) ukazuje, kde práce vzniká:
hlavní vlákno vytížené na 81 % u `css-transition` proti 59 % u `raf` a 66 %
u `css-keyframes`; rozdíl leží celý mimo skript, styly i layout. Čas procesu
řídícího grafickou kartu je u všech technik stejný.

### Práh

Doplňková série mezi 500 a 2000 prvky (`raf` a `css-transition`):

| prvků | `css-transition` / `raf` — průměrná frekvence | 1. percentil |
|---|---|---|
| 800 | 99 % | 93 % |
| 1200 | 96 % | 81 % |
| 1500 | 87 % | 48 % |
| 2000 | 46 % | 39 % |

Percentily varují dřív než průměr: při 1500 prvcích je průměr ještě na 87 %, ale
nejhorší procento snímků už na 48 %.

---

## Dosavadní zjištění pro práci

Stav k 5. 12. 2026. Data pocházejí z jednoho stroje (MacBook Air M3, Chrome 151)
a negativní kontrola má jeden běh na techniku, takže jde o pracovní zjištění.
Potvrdí je, nebo vyvrátí, závěrečné měření.

**Pro metodickou kapitolu:**

1. **Frekvence z requestAnimationFrame podhodnocuje animace na kompozitoru.**
   `css-transition` při 2000 prvcích: sonda kolem 40 snímků za sekundu, displej
   60 (rozhodnutí 13). Běžné měřiče fps počítají právě volání
   requestAnimationFrame, takže animaci na kompozitoru ukážou horší, než ji
   vidí uživatel. Proto nástroj čte snímky displeje z trace. Chybovat může
   i opačným směrem: sonda počítá volání, ne změny obrazu, takže chybný
   dokument Lottie, v němž obraz víc než polovinu okna stál, ukázala jako
   60 snímků za sekundu (rozhodnutí 14).
2. **Prezentovaný snímek neznamená, že se obraz pohnul.** Přetížený `raf`
   vyměnil displej i se starými polohami (29 zastaralých snímků v jednom běhu),
   takže pouhý počet prezentovaných snímků plynulost nadsadí. Naopak vynechání
   rozdvojených záznamů by u `css-keyframes` ztratilo 16 % snímků, které na
   displej šly (rozhodnutí 13 a 14).
3. **Měření může měřené ovlivnit.** Podrobný trace, jaký nahrává panel
   Performance v DevTools, zpomalil `css-transition` ze 40 na 28 snímků za
   sekundu. Úsporný záznam nástroje měřitelnou režii nemá (D10, rozhodnutí 14).
   Vzorkování procesoru po 100 ms výsledek posunulo, po 1000 ms ne
   (rozhodnutí 10). Profil z DevTools se proto nedá brát jako měření
   plynulosti.
4. **Statistika.** Nejdelší snímek je jen doprovodný údaj (variační koeficient
   59,5 %, rozhodnutí 4). Medián u techniky vynechávající snímky přeskakuje mezi
   jedním a dvěma rozpočty (rozhodnutí 9). 1. percentil potřebuje kolem
   300 vzorků (rozhodnutí 6). Stabilní jsou `refreshRatio` a podíl snímků nad
   rozpočtem.

**Pro výsledky a diskusi:**

5. **Animace předaná kompozitoru nezávisí na zátěži hlavního vlákna.** Při
   čtyřikrát zpomaleném procesoru klesl `raf` na 27 snímků za sekundu na sondě
   i na displeji, kdežto `css-transition`, `css-keyframes` a `waapi` držely na
   displeji 60, přestože jejich hlavní vlákno kleslo na 11–26 (negativní
   kontrola, rozhodnutí 14). Totéž ukázal skutečný úsporný režim místo
   umělého zpomalení: s Režimem nízké spotřeby na MacBooku (grid 2000) klesla
   sonda u všech technik (`refreshRatio` 0,40–0,92), ale na displeji si
   `css-keyframes` a `waapi` udržely 0,998. `raf`, GSAP a Motion klesly spolu
   se sondou (0,83–0,92) a `css-transition` na 0,79 se zhruba 248 zahozenými
   snímky za běh. Měření tak přímo dokládá teoretické tvrzení o kompozitoru:
   techniky se rozdělily podle vlákna, ve kterém animace běží.
6. **Plynulost a náročnost jsou dvě různé veličiny.** `css-transition` je na
   displeji plynulá, ale hlavní vlákno zatěžuje ze všech technik nejvíc: při
   zpomalení na něm zbylo 11 snímků za sekundu, u ostatních 22–26. V pilotu
   bylo hlavní vlákno vytížené na 81 % proti 59 % u `raf`. Uživatel rozdíl
   nevidí, ale stránce zbývá méně výkonu pro skripty a odezvu na vstup.
   Závěrečné měření se vzorkováním procesoru ověří, zda to platí napříč
   složitostí scény a zařízeními; pak jde o hlavní závěr práce.

**Vedlejší pozorování, zatím neinterpretovat:** doba od vsync po snímek, který
posunul obraz (`movedLatencyMs`), vychází kolem 57 ms u všech technik a kolem
90 ms u zpomaleného `raf`. Pravděpodobně jde hlavně o vlastnost prohlížeče
spuštěného přes Playwright na tomto stroji (viz omezení), ne o techniku.

---

## Známá omezení

- **Jedno zařízení.** Všechna dosavadní data pocházejí z jednoho stroje, jednoho
  prohlížeče (Chrome 151) a jednoho grafického rozhraní (Metal).
- **Kompozitor bez trace není vidět.** Sonda i čas hlavního vlákna pokrývají
  jen vlákno stránky; snímky na displeji dává až `traceFrames`. Safari na
  iPhonu trace nevystavuje.
- **Vytížení grafické karty se čte z operačního systému**, protože ho prohlížeč
  nevystavuje: na macOS za celou grafiku (včetně plochy a ostatních aplikací),
  na Windows jen za proces grafiky prohlížeče, na Linuxu a Androidu vůbec.
  Srovnatelné je jen mezi technikami na jednom zařízení. „CPU čas GPU procesu"
  je jiný údaj — čas procesoru, který grafiku řídí.
- **Spotřeba se neměří.** Rozhraní prohlížečů pro baterii je omezené a systémové
  měření by mísilo prohlížeč se zbytkem stroje.
- **Stránka na desktopu nevidí skutečný displej.** Playwright při pevné
  velikosti okna emuluje obrazovku stejné velikosti a poměr pixelů 1, takže
  stránka se vykresluje v poměru 1 i na displeji Retina. Fyzický displej proto
  nástroj čte ze systému (`host.display`) a podle něj odděluje podmínky měření.
  Na telefonu se nic neemuluje a stránka vidí skutečnou obrazovku.
- **Playwright spouští Chrome s vlastními přepínači**, mimo jiné s vypnutým
  *Direct Rendering Display Compositor*. Srovnání technik to neovlivní, absolutní
  čísla se ale mohou lišit od běžného prohlížeče.
- **Záznam napájení na Linuxu** je ověřený jen na ukázkových výstupech, ne na
  skutečném stroji. Na Windows je ověřený na Asusu s Windows 11 25H2: zdroj
  napájení, baterie, GUID schématu a režim podle zdroje napájení od 0.2.1,
  Spořič energie a název schématu od 0.2.2. Na jiných verzích Windows se může
  lišit, který zdroj spořič hlásí; zapsané `lowPowerModeSources` to ukážou.
- **Displej na Windows se nečte** (`host.display` je prázdné). Stránka vidí jen
  emulovanou obrazovku, takže skupiny na Windows nesou rozlišení okna, ne
  displeje. Klidovou frekvenci měří sonda (u Asusu 57,31 Hz, D18 v animbench-lab).
- **Univerzální režim nezná stránku.** Měří pevný úsek bez ustáleného okna,
  stránku neposouvá ani s ní nepracuje a klidovou frekvenci bere z prázdné
  stránky. Výsledky jsou orientační a se závěry z režimu s vestavěnou sondou
  se nesrovnávají.

---

## Co zbývá

Po závěrečném měření zvážit varování, když jsou v ustáleném okně snímky bez
aktualizace, a čtení displeje na Windows (název, rozlišení a přesná frekvence
z `QueryDisplayConfig`). Displej je součástí klíče skupiny, takže by uprostřed
měření jednoho stroje rozdělil skupiny.

1. **Android na skutečném telefonu** — jeden zkušební běh podle návodu,
   včetně bezdrátového ladění pro měření na baterii, které zatím ověřené není.
2. **Závěrečné měření** se vzorkováním procesoru (`cpuSampleIntervalMs: 1000`),
   na více zařízeních a odděleně na baterii.
