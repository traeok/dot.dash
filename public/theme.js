// Applies the saved theme before first paint. Kept as a file of its own so the
// page needs no inline script.
(() => {
  let theme = null;
  try {
    theme = localStorage.getItem("dotdash:theme");
  } catch {}
  if (theme !== "light" && theme !== "dark") {
    theme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.documentElement.dataset.theme = theme;
})();
