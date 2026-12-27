// Единый выбор вкладок верхней навигации по фактической разметке .nav-pill[data-nav].
export const NAV_PILL_SELECTOR = '.nav-pill[data-nav]';

export const NAV_TABS = ['home', 'finance', 'calendar', 'board', 'notes', 'learning'] as const;
export type NavTab = (typeof NAV_TABS)[number];

export function isNavTab(value: unknown): value is NavTab {
    return typeof value === 'string' && (NAV_TABS as readonly string[]).includes(value);
}

export function getNavPills(root: ParentNode = document): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>(NAV_PILL_SELECTOR));
}

export function findNavPill(root: ParentNode, tab: string): HTMLElement | null {
    if (!tab) return null;
    return getNavPills(root).find((pill) => pill.getAttribute('data-nav') === tab) || null;
}
