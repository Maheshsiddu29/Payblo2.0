/**
 * The checkout's stable placeholder: the same geometry as the loaded checkout (toolbar, merchant and amount, the
 * funding panel with its Pay button), so nothing jumps when the real content arrives (UX-PERF-01 C2). No hooks: it
 * renders on the server as the route's loading state and on the client while the invoice is read.
 * Inputs: label - What is being read, for assistive technology. Returns: Placeholder blocks. Errors: None.
 */
export function CheckoutSkeleton({ label = "Reading the invoice." }: { label?: string }) {
  return <div className="glass-skeleton-stack" role="status" aria-live="polite" aria-busy="true">
    <span className="glass-visually-hidden">{label}</span>
    <section className="glass-flow-intro" aria-hidden="true">
      <span className="glass-skeleton glass-skeleton-title" />
      <span className="glass-skeleton glass-skeleton-amount" />
    </section>
    <section className="glass-panel glass-stack glass-funding-reserve" aria-hidden="true"><FundingRows /></section>
  </div>;
}

/**
 * The loaded funding panel's exact structure with placeholders: heading, method line, the three detail rows and the
 * Pay button, so the panel that replaces it has the same height (UX-PERF-01 D3).
 * Inputs: None. Returns: Placeholder rows. Errors: None.
 */
function FundingRows() {
  return <>
    <h3>Funding method</h3>
    <p><span className="glass-skeleton glass-skeleton-value" aria-hidden="true" /></p>
    <dl className="glass-details" aria-hidden="true">
      {["Wallet balance", "Exact debit", "Network fee"].map((label) =>
        <div key={label}><dt>{label}</dt><dd><span className="glass-skeleton glass-skeleton-value" /></dd></div>)}
    </dl>
    <span className="glass-skeleton glass-skeleton-button" aria-hidden="true" />
  </>;
}

/**
 * The funding panel's placeholder while quotes are requested, with the panel's reserved height.
 * Inputs: None. Returns: Placeholder panel. Errors: None.
 */
export function FundingSkeleton() {
  return <section className="glass-panel glass-stack glass-funding-reserve" role="status" aria-busy="true">
    <span className="glass-visually-hidden">Checking funding methods. Requesting current terms.</span>
    <FundingRows />
  </section>;
}
