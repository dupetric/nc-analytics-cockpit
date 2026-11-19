import { queryCubeErrors } from "../src/lib/cube/guard";

const valid = [
  '<QueryCube cube="tickets" query="SELECT {Measures.offene} ON COLUMNS, {[Alter].Members} ON ROWS FROM [tickets]" />',
  '<QueryCube cube="eingang" chart="line" query="SELECT {Measures.eingang, Measures.geschlossen, Measures.saldo, Measures.schliessquote} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang]" />',
  '<QueryCube cube="mitarbeiter" query=\'SELECT {Measures.worklogs} ON COLUMNS, {[Mitglied].Members} ON ROWS FROM [mitarbeiter]\' />',
];

const invalid = [
  '<QueryCube cube="tickets" query="SELECT {Measures.kaese} ON COLUMNS, {[Alter].Members} ON ROWS FROM [tickets]" />',
  '<QueryCube cube="unbekannt" query="SELECT {Measures.offene} ON COLUMNS FROM [unbekannt]" />',
  '<QueryCube cube="tickets" query="SELECT {Measures.offene} ON COLUMNS FROM [tickets] WHERE [Zebra].[x]" />',
  '<QueryCube />',
  '<QueryCube cube="tickets" />',
  '<QueryCube query="SELECT {Measures.offene} ON COLUMNS FROM [tickets]" />',
  '<QueryCube cube="tickets" query="Kaesesalat" />',
];

let failures = 0;
for (const src of valid) {
  const err = queryCubeErrors("<div>\n" + src + "\n</div>");
  if (err) {
    failures++;
    console.error("FEHLER: gültige Query abgelehnt:", err);
  } else {
    console.log("ok (gültig):", src.slice(0, 40) + "…");
  }
}
for (const src of invalid) {
  const err = queryCubeErrors("<div>\n" + src + "\n</div>");
  if (err) {
    console.log("ok (abgewiesen):", err);
  } else {
    failures++;
    console.error("FEHLER: ungültige Query NICHT abgewiesen:", src);
  }
}
// Code fences / inline code must be ignored.
const fenced = "```mdx\n<QueryCube cube=\"tickets\" query=\"broken\" />\n```" + "\n`<QueryCube cube=\"x\" query=\"y\"/>`";
const fenceErr = queryCubeErrors(fenced);
if (fenceErr) {
  failures++;
  console.error("FEHLER: Code-Block wurde fälschlich geprüft:", fenceErr);
} else {
  console.log("ok (Code-Blöcke ignoriert)");
}

console.log(failures === 0 ? "\nALLE GUARD-CHECKS OK" : `\n${failures} FEHLER`);
process.exitCode = failures === 0 ? 0 : 1;
