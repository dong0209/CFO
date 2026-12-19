import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary, reportError } from "./components/ErrorBoundary";
import { toast } from "./state/store";
import "./styles.css";

// 沒有被任何程式碼接住的錯誤：寫進錯誤紀錄，並用提示告訴使用者「有東西出錯了」，而不是靜悄悄地失敗。
window.addEventListener("error", (event) => {
  if (/ResizeObserver loop/i.test(event.message)) return;
  reportError("未捕捉的錯誤", event.error ?? event.message);
  toast(`發生未預期的錯誤：${event.message}（已記錄）`);
});
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  reportError("未處理的 Promise 錯誤", reason);
  toast(`發生未預期的錯誤：${reason instanceof Error ? reason.message : String(reason)}（已記錄）`);
});

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
