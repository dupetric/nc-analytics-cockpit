import assert from "node:assert/strict";
import { themeCss } from "../src/lib/theme-config";
import { contrastRatio, onFill, themeDefaults } from "../src/lib/theme-tokens";

// The published stylesheet must keep the tenant's fill and make its label legible.
assert.equal(contrastRatio("#000000", "#ffffff"), 21);
assert.equal(contrastRatio("#707070", "#707070"), 1);
assert.equal(onFill("#00c8be", "#1e2855"), "#1e2855");

let checked = 0;
for (const design of ["netcup", "anexia"] as const) {
  for (const link of ["#ffffff", "#000000", "#707070", "#aaaa00", "#ff33cc", "#00ffee"]) {
    const theme = structuredClone(themeDefaults(design));
    // Include a tenant choosing very different surface colors from the design defaults.
    theme.dark = { ...theme.dark, bg: "#ededed", link };
    theme.light = { ...theme.light, bg: "#111111", link };
    const rules = [...themeCss(theme, design).matchAll(/([^{}]+)\{([^{}]+)\}/g)];
    assert.equal(rules.length, 2);
    for (const [, selector, declarations] of rules) {
      const vars = Object.fromEntries(declarations.split(";").map(d => d.split(":")));
      const light = selector.includes('[data-theme="light"]');
      const cta = design === "netcup" ? link : light ? "#212836" : "#f1f1f1";
      assert.equal(vars["--link"], link);
      assert.ok(contrastRatio(link, vars["--on-link"]) >= 4.5, `${selector} link ${link}`);
      assert.ok(contrastRatio(cta, vars["--on-cta"]) >= 4.5, `${selector} primary action`);
      checked++;
    }
  }
}
console.log(`Passed: label contrast on ${checked} custom palettes.`);
