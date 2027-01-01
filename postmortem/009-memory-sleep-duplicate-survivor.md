# 009. Git sync removed a fact that Memory Sleep had kept

Memory Sleep kept the newest of two dated copies of a Learned fact. After a later Git conflict, the fact disappeared from both machines. The same happened with two identical lines.

The conflict resolver treated every archived copy as a deletion of the entire fact. Matching the normalized text removed the newer dated copy. Matching the raw text removed the sole remaining identical copy.

The three-way merge now carries Sleep's deletion of the extra lines. Sync skips `exact_duplicate` entries when loading archive tombstones. Existing archives work even when `mergedInto` contains only a shortened preview. Expired Learned entries still use tombstones across machines.

The smoke test runs Sleep on one machine while its peer appends an unrelated fact. After rebase both copies must contain the newer dated line, exactly one copy of the identical line, and both appends.
