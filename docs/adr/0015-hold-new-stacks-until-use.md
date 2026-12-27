# Hold new stacks until they show use

This supersedes the immediate public visibility decision in [ADR-0013](0013-stacks-are-always-public.md).
Promotional submissions could get a public stack and a linked creator page just by saving a description. We still want people to save an empty setup and link a machine before choosing any tools.

New stacks carry a publication hold unless they list an approved catalog tool.
The creator and site admin can preview them. A public visitor sees the same missing page as for an unknown stack. If all of a creator's stacks are held, their public profile also shows no content and stays out of the index. Mixed profiles show only public cards to visitors.

The server removes the hold when the owner adds an approved tool, a listed tool passes review, a machine completes a sync reporting sessions or tokens, or an admin approves the stack. The CLI can link a held stack and the returned URL works publicly after a qualifying sync. Removing or rejecting a tool never restores the hold. A low quality mark blocks release. Edits and syncs keep that mark on held stacks until an admin removes it. Already public stacks keep the existing mark and report behavior.

This is a low bar. A spammer can pass by listing ChatGPT. Moderation still matters.

Deploy the Convex schema and functions together through the normal workflow. There is no migration. Existing rows lack the optional hold, exactly like a stack that has passed review. Only creation can set it. Keep the gate in place on rollback while any holds exist.
