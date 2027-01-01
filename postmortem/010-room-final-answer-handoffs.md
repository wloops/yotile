# 010. Room handoffs used progress messages as replies

A Bot could mention a teammate while reporting progress and then finish with `(no output)`. Rooms joined every assistant message in the run, published the progress, and woke the teammate. The live completion handler, background watcher and room-open recovery all used that same rule. A late background answer could also clear a handoff pause when the active queue was empty.

All three paths now select the completed answer from the run’s turn items. Unphased providers use the last completed assistant reply. Live previews still show progress. A late reply can add a teammate to the pending list while the room waits for confirmation. Posting a new human message starts a new round after the write succeeds.

The smoke suite checks a silent final answer after a progress mention. Frontend tests exercise reply selection and deliver multiple completions through the lane watcher while a handoff is paused.
