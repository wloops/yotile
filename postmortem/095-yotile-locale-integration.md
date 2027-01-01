# PM-095 · Yotile locale integration

The English default exposed assertions that assumed Chinese. Browser localization also introduced React and app path aliases into overlay modules loaded directly by the Node smoke suite. Node now imports a dependency-free locale selector with an English default. The web localization module registers the browser resolver, which follows the app language setting.

The retired-chat notice originally resolved its label during module load. It now subscribes to locale changes while the read-only guard keeps its existing send and navigation checks. The Chromium regression verifies that an open retired chat updates its notice when the locale changes, and the Node smoke suite continues to import the same overlay modules directly.

The expanded CI run also exposed a teardown race in the semantic-memory HTTP smoke test. The fixture cleanup could race writes from the daemon it had started. The test now stops and awaits that process before removing its temporary files and disables the unrelated Routine timer.
