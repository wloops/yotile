# PM-068 · Bot settings crash on model option maps

On 2026-12-31, opening Review Bot settings threw a TypeError in Nightly 0.1.19-nightly.20261227.6859. The source map resolves the crash to getRawSelectionValueById in packages/shared/src/model.ts. The Bot editor passed the daemon's JSON option map directly to TraitsPicker, which reads an array of selections.

The governance CLI accepted only maps. The daemon also accepted arrays and returned the stored shape verbatim. SQLite kept the stored profile JSON. T3's model selection schema already decodes both formats.

The daemon now returns selection arrays, and both profile writers normalize new values after validation. The editor decodes the selection before rendering, including when an older daemon returns a map. Existing maps are valid input and can be read without a database migration. Regression tests cover legacy HTTP reads, governance writes, and rendering with legacy options.
