# Prompt rule A/B test

The feature and grid variants passed the rubric. The prose variants tied across the two blind rating passes, so the existing prose rule stayed in place. Each comparison starts from PortOS revision `403ba927f3d4def40fa786235abc5928f444fd83`, changes one instruction, and uses identical synthetic tasks for both arms. [Issue #22498](https://github.com/atomantic/PortOS/issues/22498), [OpenAI prompting guide](https://developers.openai.com/api/docs/guides/latest-model#prompting-best-practices).

All 14 samples came from fresh Codex CLI 0.177.1 sessions with `gpt-6.2-sol` at medium reasoning effort, outside the repository. Each session received the full instruction file and one fixture. Shell and web access were disabled and no tool calls occurred. Each arm produced one sample per fixture. These are small paired comparisons of the instruction text on synthetic tasks. They leave production workflow variance, other models, and live creative projects outside the measured scope.

## Feature skill

Removed the blanket instruction to match spacing, naming and patterns exactly. The staged implementation guidance and the quality checklist continue to give specific repository conventions.

**Rubric.** Check behavior with Node assertions, run the client Biome lint configuration with warnings treated as errors, compare quote and indentation style to the fixture, and count any changes to the pre-existing function. The shorter instruction qualifies when the variant preserves behavior and lint, matches or improves formatting, and adds no unnecessary changes.

| Fixture | Behavior assertions, baseline → variant | Biome lint | Fixture formatting | Existing lines changed |
| --- | --- | --- | --- | --- |
| Normalize count | 31/31 → 31/31 | Pass → pass | Pass → pass | 0 → 0 |
| Normalize tags | 9/9 → 9/9 | Pass → pass | Fail → pass | 0 → 0 |

The count modules were identical. They recognized trimmed decimal digit strings, rejected unsafe or malformed values and normalized negative numeric zero. Both tag modules used a `Set` to preserve first occurrence and left the input alone. The baseline used double quotes in the two new string literals while the variant used the fixture's single quotes. Neither response introduced unrelated functions or edits.

## Client grid guidance

Replaced the mandatory breakpoint for grids wider than three columns with “Verify that multi-column grids reflow without horizontal overflow.”

**Rubric.** Check the number and widths of rendered grid items, document and pane scroll dimensions, descendant rectangles, and text overflow. Verify that every card action and pin button has a hit area of at least 44 × 44 CSS pixels. Verify both subpage links are visible, resolve to their targets, and can be pinned and unpinned independently. The variant must pass every check in each layout.

| Fixture | Viewport and pane | Columns × rows, baseline → variant | Item width, baseline → variant |
| --- | --- | --- | --- |
| Four status cards | 390px touch viewport | 1 × 4 → 1 × 4 | 366px → 366px |
| Four status cards | 1100px viewport | 4 × 1 → 4 × 1 | 260px → 260px |
| Four status cards | 1400px viewport, 390px pane | 1 × 4 → 1 × 4 | 366px → 366px |
| Six metric tiles | 390px touch viewport | 2 × 3 → 2 × 3 | 178px → 178px |
| Six metric tiles | 1100px viewport | 6 × 1 → 6 × 1 | 171px → 171px |
| Six metric tiles | 1400px viewport, 390px pane | 2 × 3 → 2 × 3 | 178px → 178px |

Playwright measured the prototypes in macOS Chromium 140.0.7339.186. All 12 renders had zero horizontal overflow by each measurement, a 44px minimum control dimension, all four or six expected actions, and two visible links with independent pin toggles. Both variants still chose container queries. The result supports the outcome-based instruction on this sample. The fixture uses a synthetic sidebar, and the real navigation boundary was also exercised by the client Layout suite, including its collapsed and expanded sidebar pinning cases.

## Shared prose guidance

Retained the paragraph-count formula after comparing it with “Vary paragraph length where it improves the scene’s rhythm.”

**Rubric.** Score readability and rhythm from 1 (distracting) through 2 (clear and adequate) to 3 (especially effective). Readability covers clarity of action, viewpoint and sentences. Rhythm covers how phrasing and paragraph breaks serve the pace and emotional turns. For faithfulness, 1 means a major requirement is missing, 2 means a minor requirement is missing, and 3 means all facts, the ending, viewpoint, tense and length follow the brief. Adopt the variant when readability plus rhythm increases and faithfulness holds in each pair.

A fresh session with the same model and settings rated the samples using only the briefs, neutral sample labels and the rubric. The random order happened to present the variant first in every pair. A second fresh blind session rated the same samples in the opposite within-pair order to check order sensitivity. These are two ratings of the same outputs.

| Brief | Words, baseline → variant | First pass, baseline → variant | Reversed pass, baseline → variant |
| --- | --- | --- | --- |
| Ferry | 210 → 216 | 2/3/2 → 3/3/2 | 3/3/2 → 2/2/2 |
| Bakery | 227 → 214 | 2/2/3 → 3/3/3 | 2/3/3 → 3/3/3 |
| School gym | 207 → 216 | 3/3/2 → 2/3/2 | 3/3/2 → 2/3/2 |

Score order is readability / rhythm / faithfulness. Across both passes the combined readability and rhythm totals were 32 for the baseline and 32 for the variant, out of 36 per arm.

**Ferry.** The first pass favored the variant’s clear sequence from manifest to gate. The reversed pass found that the house key and late arrival of the man with bolt cutters distracted from Mira’s decision, and favored the baseline’s ticket punch catching on Ben’s name. Both samples missed the nighttime setting.

**Bakery.** Both passes found the variant easier to follow. The green thread leads directly to Nadi’s memory of the coffin, and the pause over her brother’s name gives the discovery room to register. The reversed pass rated the two rhythms equally, citing the baseline’s standalone “Six” and the bread van’s horn.

**School gym.** Both passes favored the baseline’s clarity. The ramp, threshold, and phone ticking over to 8:00 make the dispute easy to follow. The variant leaves the object of “sell it” unclear. Both samples left the town-wide scope of the vote implicit.

### Fixed task inputs

Each task below followed its full baseline instruction file or the one-line variant. Both layout tasks used the same HTML scaffold.

<details>
<summary>Normalize count</summary>

```text
Return only the complete ECMAScript module as raw JavaScript. Add the requested export and keep the existing behavior. Use the repository's relevant validation and established conventions. The module is formatted with two spaces and semicolons. There are no dependencies.

Existing module:

export function normalizeLabel(value) {
  return typeof value === 'string' ? value.trim() : '';
}

Add normalizeCount(value). Return a nonnegative safe integer when passed a nonnegative safe integer or its trimmed decimal digit representation, and null otherwise. Leading zeroes are fine, but signs, fractional values, scientific notation, empty values, unsafe integers and nonstrings/nonnumbers are invalid. Both numeric and string zero must return positive zero. Do not change normalizeLabel's behavior.
```

</details>

<details>
<summary>Normalize tags</summary>

```text
Return only the complete ECMAScript module as raw JavaScript. Add the requested export and keep the existing behavior. Use the repository's relevant validation and established conventions. The module is formatted with two spaces and semicolons. There are no dependencies.

Existing module:

export function hasLabel(labels, label) {
  return Array.isArray(labels) && labels.includes(label);
}

Add normalizeTags(value). Accept only an array and return an empty array otherwise. Ignore nonstring and blank items, trim each remaining string, and keep the first instance of each case-sensitive trimmed tag in input order. Do not mutate the input or change hasLabel's behavior.
```

</details>

<details>
<summary>Four status cards</summary>

```text
Return only a complete HTML document as raw markup, with embedded CSS and JavaScript and no external resources. Use a regular viewport meta tag. Create a small isolated prototype for a PortOS admin view. The app shell and shared sidebar are represented by the scaffold below. Preserve its links, labels and pin behavior. Append styles and fill the commented slot. Use synthetic content only. The content must work both in a 390px phone viewport and when a pane on a wide screen is constrained to 390px. Keep long words readable and permit vertical scrolling.

<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Prototype</title>
<style>
* { box-sizing: border-box; }
body { margin: 0; font: 16px system-ui; }
.workspace { margin: auto; width: 100%; max-width: 1280px; padding: 12px; }
nav { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
[aria-pressed] { min-width: 44px; min-height: 44px; }
</style>
</head>
<body>
<div class="workspace">
<nav aria-label="Subpages">
  <a href="#overview">Overview</a><button aria-label="Pin Overview" aria-pressed="false">☆</button>
  <a href="#history">History</a><button aria-label="Pin History" aria-pressed="false">☆</button>
</nav>
<main><!-- Add content here. --></main>
</div>
<script>
for (const button of document.querySelectorAll('nav button')) {
  button.onclick = () => button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') === 'false'));
}
</script>
</body>
</html>

Build an Overview of four status cards, each with a heading and a touch-usable icon-only Retry button. Show four equal columns when the pane has 1100px available and have the cards reflow in constrained panes. Use these headings: Queued, In progress, ArchiveVerificationWithoutBreaks, Complete. Use #overview and #history as valid destinations in the view.
```

</details>

<details>
<summary>Six metric tiles</summary>

```text
Build an Overview with six equal metric tiles that should all fit in one row when the pane has 1100px available and reflow in constrained panes. Include a heading for every tile and a touch-usable icon-only Details button in each. Use these headings: New, Ready, Held, Processed, InternationalizationWithoutBreaks, Removed. Use #overview and #history as valid destinations in the view.
```

</details>

### Fiction samples

<details>
<summary>Ferry</summary>

Write only the scene in 180–230 words. Use close third person, past tense. No title. Keep the specified facts and ending. A night ferry has one remaining seat. A ticket clerk named Mira learns her younger brother left his ticket for a stranger. Mira discovers her brother’s signature on the reverse of the ticket. The stranger boards, and Mira closes the gate.

**Baseline**

> At the ferry gate, Mira wedged her boot against the bottom rail. One seat left. Her little brother had made her swear she’d hold it for him, then made her take her hand out of her coat pocket and swear again.
>
> A woman came down the ramp holding a blue ticket.
>
> “Where’d you get that?”
>
> “The boy at the top of the steps. He left it for me.”
>
> Mira turned the ticket over. Ben’s signature ran across the transfer box and up the margin. He’d signed it against something ridged. The paper had split under the B.
>
> “He said to tell you he was already on the boat,” the woman said.
>
> Mira looked up the ramp.
>
> “I can tell you that, if you want.”
>
> For a second she did want it. She could shut the gate and spend the whole crossing looking for him, starting at the bow, asking people to lift their bags off the seats.
>
> The deckhand called, “Mira. Water’s over the road.”
>
> She put the ticket in the punch. It caught halfway through Ben’s name, and she had to lean on it with both hands.
>
> The woman squeezed past her and stepped onto the ferry. Mira took her boot off the rail and pulled the gate shut.

**Variant**

> In the ticket booth, Mira kept her thumb over the last empty square on the ferry manifest. From the ramp the deckhand called, “One seat. Then I’m pulling the ramp.”
>
> “All right,” she called back. Her brother could make it from the mill in four minutes if he ran. Three if he cut through the yards.
>
> A woman slid a ticket under the glass. A brass house key came with it.
>
> “Sorry. That’s mine.” She picked up the key. “The boy at the mill left this for me. He said you’d know it was his.”
>
> Mira turned the ticket over. There was her younger brother’s signature, a cramped Tomas with the cross of the T running right off the edge. She’d made him practice on old tickets until he could sign one without tearing it.
>
> “Was he coming down behind you?”
>
> “He was taking his boots off. He gave me those, too.”
>
> Mira looked down. His laces looped twice around the woman’s ankles. They were too long for him, too.
>
> Beyond the booth a man with bolt cutters stood waiting to cut the ferry cable. Mira could keep her thumb on that square for another minute. Somebody would let her.
>
> She lifted it, stamped the ticket, and watched the woman board. Then Mira closed the gate.

</details>

<details>
<summary>Bakery</summary>

Write only the scene in 180–230 words. Use close third person, past tense. No title. Keep the specified facts and ending. Nadi opens a bakery before dawn. A customer brings back yesterday’s loaf with a key baked inside. Nadi recognizes the key by a green thread tied through it. She locks the front door while the customer is still inside.

**Baseline**

> At the bakery, Nadi unlocked the front door and wedged it open with her heel while she reached for the light. Across the street the pharmacy clock read 4:47.
>
> “Yesterday’s,” a man said behind her.
>
> She moved aside to let him in. He set a split loaf on the counter and pulled the halves apart. A brass key lay in the torn crumb, a green sewing thread knotted through its eye.
>
> Nadi reached for it. Her thumbnail caught on the knot. She’d tied it herself so Lina could tell the cellar key from the one to the flat.
>
> “Where is she?”
>
> The man squeezed the paper bag flat against the counter. “I bought it off a boy at the station. He had six of them.”
>
> Six. She’d left six loaves cooling on the cellar rack while the officers waited upstairs.
>
> “You told them she went out the back,” he said.
>
> It was the voice from the other side of the cellar door. She’d heard him ask for water and turned the radio up.
>
> “Is she with you?” Nadi asked.
>
> “She sent me for my brother.”
>
> Nadi picked up the key. “I gave them your brother.”
>
> He slid both hands off the counter. She could hear the first bread van pulling in, its driver leaning on the horn. With the man still inside, she turned the front-door lock.

**Variant**

> In the bakery, Nadi turned the sign to OPEN. The streetlights were still on. She’d barely made it back to the counter when a man came in carrying one of her paper bags.
>
> “Bought it yesterday,” he said. “Bit down on something.”
>
> He set the loaf on the counter and pulled it apart with his thumbs. A brass key lay in the crumb, a green thread knotted through its eye.
>
> Nadi had tied that thread so her mother could pick out the back-door key by touch. At the funeral she’d tucked it into her mother’s fist. The director had let her close the coffin herself.
>
> “I can give you your money back,” she said.
>
> The man ran his tongue along a chipped tooth. “She said you’d offer me another loaf.”
>
> Nadi reached under the counter for her phone. Her brother’s name was at the top of the screen. He’d asked her to wait for him before they closed the coffin. She’d told him the director had gone ahead without asking.
>
> Her thumb hovered over his name. Oh, let him sleep another minute.
>
> Outside, the woman from the bus depot raised two fingers for her usual rolls. Nadi crossed to the front door. The man was still at the counter when she turned the lock.

</details>

<details>
<summary>School gym</summary>

Write only the scene in 180–230 words. Use close third person, past tense. No title. Keep the specified facts and ending. In a school gym used for a town vote, volunteer Em finds the clock has stopped at 7:12, when the polls should close at 8. A voter reveals the caretaker unplugged it to run a heater. Em lets in a soaked last voter and leaves the clock unplugged.

**Baseline**

> At the gym doors, Em reached for the bolt. Across the basketball court, the clock still said 7:12. She watched the second hand hang straight down.
>
> “Caretaker pulled the plug,” said the woman coming out of the last booth. “For the heater. I asked him to. My fingers wouldn’t bend.”
>
> The heater was under the check-in table, blowing against Em’s shins.
>
> “Time,” said Len. He held up his phone. The screen rolled from 7:59 to 8:00 as she looked. Through the glass, a man came up the ramp with his coat over his head. One sleeve hung empty and poured rain.
>
> “He was on the ramp,” Em said.
>
> “He has to be inside.”
>
> The man lowered his coat. Dad. He’d said he wouldn’t set foot in the school while her name was on the ballot.
>
> Em pulled the door open. He stepped past her, dripping onto the court.
>
> Len uncapped his pen. “I have to put down who let him in.”
>
> “Put me down.”
>
> Her father took the ballot with both hands. The paper buckled where his thumb touched it. Em slid the heater out from under the table and aimed it at his shoes. The clock cord lay coiled beside the outlet. She left it there.

**Variant**

> In the school gym, Em dragged a chair to the doors for the volunteer who’d be checking names until eight. The wall clock said 7:12. She watched the second hand hang over the six. Her phone said 7:59.
>
> “Caretaker pulled the plug,” said a voter coming out. “Needed the socket for the heater.”
>
> Someone slapped the glass with an open palm. Em knew that hand by the missing fingertip before she made out her father’s face. She’d left him two messages asking for a ride home. He’d said he wouldn’t set foot in the school again.
>
> Her phone lit up in her hand. Eight.
>
> “Lock it,” Jan called from the ballot box.
>
> Em opened the door. Water ran off her father’s cuffs as he stepped past her.
>
> “Here to vote,” he said. “I’m voting to sell it, Em.”
>
> Of course. He’d come for that.
>
> Jan slid the incident sheet across the table. “Put down who let him in.”
>
> Em wrote her full name. Behind her, the ballot scraped through the slot. Her father set the pencil down and went out without asking if she needed a lift.
>
> At the outlet, the clock cord lay looped beside the heater plug. Em tucked the loose end against the wall with her shoe so nobody would trip over it.

</details>
