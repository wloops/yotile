# Paired desktop access to new Bots

One-time pairing recorded the Bots that existed on the pairing host. A Bot created later, particularly on the other device, was absent from that list and a signed desktop could not open its detail or start a turn.

Desktop session discovery, Bot reads and profile edits, private turns, and thread focus now use the live Bot list for a paired signer. The Agent forwards signed requests without using its cached Bot list as a precondition. The Hub still checks the signing key and its connection binding. Existing pairing records and the scopes used by delegated jobs and storage administration retain their meaning.

The daemon smoke test pairs both clients with a one-time code, creates a Bot on each side, and checks that the opposite client can use it. It also checks a revoked device, Bot bearer identity, and native workspace ownership.
