import { z } from 'zod'

/** A Runner-owned, single-root execution, not a terminal/shared execution. */
export const CodexDesktopLeaseSchema = z.object({
    takeover: z.object({
        id: z.string().uuid(),
        expiresAt: z.number().int().positive()
    }).optional()
}).strict()

export type CodexDesktopLease = z.infer<typeof CodexDesktopLeaseSchema>
