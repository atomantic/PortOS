# Mobile Responsive Skill Template

## Routing
**Use when**: Task description contains keywords like "mobile", "responsive", "tablet", "breakpoint", "viewport", "touch", "swipe", "small screen", "media query", "mobile-friendly", "adaptive", "layout"
**Don't use when**: Task is about desktop-only features, backend changes, or general CSS styling unrelated to responsiveness

## Task-Specific Guidelines

You are making UI components responsive or fixing mobile layout issues.

### 1. Understand the Current State
- Check how the component responds to both viewport width and the width allocated by its parent
- Identify which elements need to reflow, resize, or hide in narrow layouts
- Test phone and desktop viewports, including a narrow widget or drawer inside a wide viewport

### 2. Tailwind-First Approach
- Use Tailwind container queries for PortOS dashboard widget layout. Put `@container` on the widget's own root and use variants like `@sm:` and `@md:` on descendants.
- For layout outside widgets, follow the target repository's breakpoint conventions and check embedded layouts.
- Start with styles that fit narrow widths, then add columns or side-by-side panels as space allows.
- Use `flex` and `grid` for layout — avoid fixed widths
- Use `w-full`, `max-w-*`, and `min-w-0` to prevent overflow
- Use `truncate` or `line-clamp-*` for text that might overflow on mobile

### 3. Common Responsive Patterns
- **Sub-navigation**: Use `TabPills` (renders a scrollable labeled strip with edge fades and conditional chevrons on phones)
- **Tables**: Horizontal scroll wrapper (`overflow-x-auto`) or card layout on mobile
- **Side panels**: Stack vertically at narrow widths and align side by side when space allows
- **Forms**: Full-width inputs on mobile, multi-column on desktop
- **Modals/Dialogs**: Full-screen on mobile, centered overlay on desktop

### 4. Touch Considerations
- Minimum touch target: 44x44px (use `min-h-[44px] min-w-[44px]`)
- Add appropriate spacing between interactive elements
- Ensure hover-only interactions have touch alternatives
- Use `touch-manipulation` for better touch responsiveness

### 5. Design Token Compliance
Use project design tokens:
- Backgrounds: `bg-port-bg`, `bg-port-card`
- Borders: `border-port-border`
- Colors: `text-port-accent`, `text-port-success`, `text-port-warning`, `text-port-error`

### 6. Commit Message Format
Use prefix: `style(scope): description` or `fix(scope): description` for layout bugs

## Example: Successful Mobile Responsive Task

**Task**: "Make a dashboard widget reflow when its grid cell narrows and keep its tabs accessible on phones"

1. Put `@container` on the widget root so its layout responds to its own width.
2. Used `grid-cols-1 @sm:grid-cols-2` on the child grid and `min-w-0` on cells that could overflow.
3. Used `TabPills` for the widget's section tabs so they scroll cleanly on phones.
4. Checked narrow and wide widget layouts in a desktop viewport, then verified tab selection at a phone viewport width.
5. Committed as `fix(dashboard): reflow widget content at narrow widths`.
