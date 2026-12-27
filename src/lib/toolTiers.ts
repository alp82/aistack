import type { Infer } from "convex/values";
import type { ToolSubmission } from "../../convex/lib/toolSubmission";

export type DraftTool = Infer<typeof ToolSubmission>;

export function toolTiers(tiers: DraftTool["tiers"], now: number) {
	return tiers.map((t, i) => ({
		tierId: `tier-${i + 1}`,
		name: t.name,
		pricing: {
			pricingType: t.pricingType,
			...(t.pricingType === "fixed" || t.pricingType === "mixed"
				? {
						fixed: {
							currency: "USD",
							amount: t.fixedAmount ?? 0,
							period: t.fixedPeriod ?? ("month" as const),
						},
					}
				: {}),
		},
		isDefault: i === 0,
		updatedAt: now,
	}));
}
