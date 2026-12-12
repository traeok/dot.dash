import { useStore } from "../store";
import { Glyph } from "./Glyph";

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast">
          <Glyph
            shape={toast.tone === "good" ? "dot" : "dash"}
            tone={toast.tone === "good" ? "good" : "bad"}
          />
          {toast.text}
        </div>
      ))}
    </div>
  );
}
