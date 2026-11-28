(() => {
  const scheme = document.querySelector('meta[name="color-scheme"]');
  const system = matchMedia("(prefers-color-scheme: dark)");
  if (!scheme.hasAttribute("data-desktop")) {
    try {
      const saved = localStorage.getItem("baton.theme");
      if (saved === "light" || saved === "dark") scheme.content = saved;
    } catch {
      // The browser can disable storage while still allowing system appearance.
    }
  }
  const apply = () => {
    document.documentElement.dataset.theme = scheme.content === "light dark"
      ? (system.matches ? "dark" : "light")
      : scheme.content;
  };
  apply();
  system.addEventListener("change", apply);
  new MutationObserver(apply).observe(scheme, { attributeFilter: ["content"] });
})();
