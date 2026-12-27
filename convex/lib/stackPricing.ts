// Fixed subscriptions without an amount have no plan. Free plans carry an explicit zero.
export function unpriced(tool: {
  priceKind?: string
  price: { pricingType?: string; fixed?: unknown }
}) {
  return tool.priceKind === 'regular' && tool.price.pricingType === 'fixed' && !tool.price.fixed
}
