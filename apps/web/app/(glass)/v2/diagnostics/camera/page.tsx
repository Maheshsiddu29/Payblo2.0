import { Toolbar } from "../../controls.tsx";
import { CameraDiagnostics } from "../../camera-diagnostics.tsx";

export const metadata = { title: "Camera diagnostics", robots: { index: false } };

/** Inputs: None. Returns: The camera diagnostic screen inside the Glass shell. Errors: None. */
export default function CameraDiagnosticsPage() {
  return <main id="payblo-content" tabIndex={-1} data-backdrop="review" className="glass-phone glass-flow glass-backdrop">
    <Toolbar title="Camera diagnostics" back="/v2/scan" close="/v2/home" />
    <CameraDiagnostics />
  </main>;
}
