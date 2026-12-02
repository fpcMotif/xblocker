---
target: entrypoints/popup entrypoints/content
total_score: 23
p0_count: 0
p1_count: 3
timestamp: 2026-11-16T03-52-25Z
slug: entrypoints-popup-entrypoints-content
---
## Design Health Score

| # | Heuristic | Score | Key Issue |
|---|-----------|-------|-----------|
| 1 | Visibility of System Status | 3 | Progress, toasts and the sync dot work. "Protecting x.com" is always true, so it signals nothing. |
| 2 | Match System / Real World | 3 | "Sync failed. Tap retry." on desktop, and the button says "Sync now", not "Retry". |
| 3 | User Control and Freedom | 2 | "Block all" has no undo and no cancel once it starts. |
| 4 | Consistency and Standards | 2 | Code and DESIGN.md disagree in six places. Three different shield icons mean three things. |
| 5 | Error Prevention | 2 | One click blocks every loaded reply. "Confirm destructive actions" does not cover it. |
| 6 | Recognition Rather Than Recall | 3 | Rail footer has two icon-only buttons with no visible label. |
| 7 | Flexibility and Efficiency | 2 | No keyboard shortcut for the bulk actions. |
| 8 | Aesthetic and Minimalist Design | 2 | Hero-metric tile, four cards, red glow at rest. Popup grew to 475 px tall. |
| 9 | Error Recovery | 2 | Modal invalid state is a red border only, with no message. |
| 10 | Help and Documentation | 2 | Toggle captions help. Nothing explains what "Block all" will touch. |
| **Total** | | **23/40** | **Acceptable** |

## Anti-Patterns Verdict

LLM assessment: fails the product slop test. The popup uses the hero-metric template that PRODUCT.md lists as an anti-reference. The rail uses the red "blocker" look that PRODUCT.md also lists as an anti-reference. Blur-and-scale entrances are decoration, not state feedback.

Deterministic scan: 1 finding. `entrypoints/popup/main.ts:66` animates `width` on the switch thumb (layout property animation). No false positives.

Measured contrast (WCAG): white on danger 4.38, white on success 3.07, primary link on card 3.18, count pill on red 3.24, red placeholder on input 3.77. All are under 4.5.

## Priority Issues

- [P1] Popup leads with a vanity metric. A 44 px "900" in an inverted tile dominates a surface whose job is a two-second status check. It shows a giant "0" when empty. Fix: one quiet ledger line, no cards, target height under 340 px. Command: distill.
- [P1] "Block all" is loud at rest. Solid red plus a red glow sits on x.com permanently. It breaks principle 2 ("quiet by default, decisive on action") and the "no aggressive blocker aesthetics" anti-reference. Fix: near-black hero at rest, danger tint on hover and press only. Command: quieter.
- [P1] Bulk block has no safety net. One click blocks up to maxReplies accounts with no confirm and no undo. Fix: act immediately, then offer Undo in the toast for five seconds. Command: harden.
- [P2] Five text and control colours fail AA. Fix: darken success and danger fills for white text, use ink for the settings link. Command: polish.
- [P2] Whitelist modal is a modal as first thought. It also adds a decorative badge, and its error state is colour only. Fix: anchored popover from the rail, inline error text. Command: distill.
- [P2] Motion is decorative. 240 ms blur entrances, a stagger on a three-row panel, and an animated width. Fix: 160 to 200 ms, transform and opacity, no blur. Command: quieter.
- [P3] DESIGN.md no longer describes the product. Command: document.

## Persona Red Flags

- Owner mid-scroll: the red button and blue puck pull the eye from the thread. Three stacked dark toasts cover reply text.
- Alex (power user): no shortcut for Block all. The popup needs a scroll-length look to reach settings.
- Sam (accessibility): invalid input is signalled by colour alone. Drag handle is 21 by 30 px. Switch is 36 by 20 px against a 42 by 24 spec.

## Minor Observations

- Rail radius is 22 px. The system caps cards at 16 px.
- Rail and toast pair a 1 px border with a 20 px blur shadow.
- The dark rail could not be checked. The harness detects theme before its dark background applies.
- Shield icon is used for brand, whitelist and session count.

## Questions to Consider

- Does the popup need numbers at all, or only "working" and a link to settings?
- Should the rail show a count before it shows a button?
- Would Undo make "Confirm destructive actions" unnecessary?
