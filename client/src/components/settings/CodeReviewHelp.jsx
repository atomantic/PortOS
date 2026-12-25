// The once-per-page explanation for Code Reviewers. Tier cards used to repeat
// this beside every fallback, and the page opened with the same paragraphs
// again. Consequences that belong next to a control stay on the page; this
// drawer is the reference for how the chain behaves.

function Section({ title, children }) {
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-semibold text-port-text">{title}</h3>
      <div className="space-y-2 text-sm text-port-text-muted leading-relaxed">{children}</div>
    </section>
  );
}

export default function CodeReviewHelp() {
  return (
    <div className="space-y-5">
      <Section title="Which tier runs">
        <p>Primary is tried first. The first tier whose reviewers are all available runs. One paused member skips that whole tier.</p>
        <p>If every tier has a paused member, Primary still runs and those reviewers report unavailable. Status on the tier is a preview of this draft. It changes when you save.</p>
        <p>Tasks that pin their own reviewers keep that override.</p>
        <p>Clearing every tier turns AI review off. Forge reviewers in the section below the tiers stay in place.</p>
      </Section>
      <Section title="Order inside a tier">
        <p>Configured providers and local models run before standalone CLI and Copilot reviewers. A move that would put a CLI reviewer ahead of a configured provider or local model is put back into that order.</p>
        <p>Model, effort, optional, and max-round pins belong to the reviewer, not the tier. The same reviewer in two tiers shares one pin.</p>
      </Section>
      <Section title="Moving tiers and reviewers">
        <p>Drag a handle with a pointer or touch. From the keyboard, press Space on a handle, move with the arrow keys, then Space to drop. Escape cancels.</p>
        <p>Tap a fallback tier to make it Primary; the other tiers keep their order below it. The up and down arrows move a tier one step. Tier, on a reviewer row, moves one reviewer without dragging.</p>
        <p>Fallback tiers show a summary until you open them with the pencil. Drop a reviewer on a closed tier to add it there.</p>
      </Section>
      <Section title="Providers and legacy backends">
        <p>Add a configured provider, then set its model and effort on the row. The account and transport stay attached to that provider. Choose Custom… on the model menu to type an id that is not in the catalog.</p>
        <p>Standalone / legacy backend is the direct CLI, local runtime, and Copilot list. Those identities do not pick a provider account.</p>
      </Section>
      <Section title="Review access">
        <p>CLI providers use the strictest review mode their harness enforces: read-only sandboxes (such as Codex) may inspect surrounding code in the task checkout without writing, no-tool harnesses (such as Claude Code and Grok) review only the diff with tools disabled, and harnesses without an enforced mode run in a throwaway scratch directory with the diff inlined. CLI reviews use the restricted environment allowlist, except for the reviewer’s own configured provider authentication or credential bootstrap; a scratch directory is not an OS sandbox and does not isolate those credentials. API providers receive the diff without repository tools. A tool-free transport is not required for code review.</p>
        <p>Public claim-comment screening remains a separate, enforced tool-free stage.</p>
      </Section>
      <Section title="Row controls">
        <p>Optional (~opt) still runs the reviewer, but an inconclusive result, timeout, or provider/transport failure does not block the merge. An unresolved accepted finding, rejection, failed build or test, or push failure still blocks.</p>
        <p>Max caps review, fix, and re-review rounds. Blank uses the reviewer’s built-in cap. 0 means loop until clean.</p>
        <p>Stop mode, under the tiers, decides whether every reviewer must finish or the loop can stop earlier. It applies when two or more reviewers are configured.</p>
      </Section>
      <Section title="Forge reviewers">
        <p>GitHub and GitLab usernames gate the merge and are not members of a tier. Separate names with commas or newlines. Enter adds the list. An invalid name or a full roster leaves the draft so you can correct it.</p>
      </Section>
    </div>
  );
}
