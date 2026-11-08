// The limits of create_presentation as the plan prompt states them. electron/ai/tools/presentation.cjs owns them (the page cannot
// load that file); scripts/apitools-check-renderer.ts keeps this copy equal to it.
export const DECK_LIMITS = { slides: 30, total: 6000 } as const;
