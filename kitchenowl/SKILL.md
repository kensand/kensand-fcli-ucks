---
name: f-kitchenowl
description: Query and control a KitchenOwl household (shopping list, meal plan, recipes, items) via `f kitchenowl` instead of curling /api with a hand-rolled bearer.
---

# f kitchenowl - shopping list, meal plan, recipes

Instance: https://kitchenowl.kensand.net (upstream TonynST/kitchenowl, backend
version 128 measured at `/api/health/…`).

## Credentials

One cred, named `kitchenowl`, holding a **long-lived token** - or `url|token`
for a non-default instance.

Names tried in order: the instance host (`kitchenowl.kensand.net`), then the
bare `kitchenowl`. Host-derived names are creds' rule (`credNamesFor`), so a
second instance needs no config beyond the url.

```
f creds set kitchenowl <long-lived-token>
```

A long-lived token comes from a 15-minute access token:

```
f kitchenowl token <access-token>     # prints the long-lived one; store it
```

`--url` / `KITCHENOWL_URL` / `kitchenowl.baseUrl` in `f.config.json` override
the base; `--token` / `KITCHENOWL_TOKEN` override the cred. Auth is
`Authorization: Bearer <token>`.

An **access** token is refused up front: it carries `exp` and expires after
15 minutes (upstream `JWT_ACCESS_TOKEN_EXPIRES`), so a cred holding one fails
with `expired token` plus the exchange command. Long-lived tokens are created
with no `exp` and never expire.

## Common workflows

```
f kitchenowl ls                     shopping list
f kitchenowl add milk 2 l           add (qty goes to the item description)
f kitchenowl add "sourdough"        add, no amount
f kitchenowl rm milk                remove from the list
f kitchenowl done                   tick everything off
f kitchenowl done --since 6h        tick off what was added in the last 6h
f kitchenowl recent 15              recently added (history, not the open list)
f kitchenowl suggest milk           what the household buys repeatedly
f kitchenowl plan                   meal plan, all days
f kitchenowl plan tomorrow          one day (today|tomorrow|mon..sun|YYYY-MM-DD)
f kitchenowl plan-add "Dal soup" fri
f kitchenowl plan-rm "Dal soup"
f kitchenowl recipes                recipes by name
f kitchenowl recipe "Dal soup"      one recipe + ingredients
f kitchenowl item chicken           one item + the recipes using it
f kitchenowl urls                   resolved base + token provenance
```

## No pantry, no quantities

KitchenOwl has **no stock/pantry model**: `f kitchenowl items` is a household
item catalogue with no amounts, and there is no `add to pantry` to skip. The
mutable state is the shopping list and the planner.

There is **no quantity or unit field**. Amounts live in the free-text item
`description`, which is what the web app writes when you type "2 l" next to an
item (upstream `app/util/description_splitter.py`, units `mg|g|kg|ml|l|x`).
`f kitchenowl add milk 2 l` therefore stores `name="milk"`,
`description="2 l"`. `note` sets that text directly.

## Addressing

Items, lists and recipes take an id or a name substring. An ambiguous
substring lists the candidates and asks for the id. `ls`, `add`, `rm`, `done`
and `note` act on the household's `default_shopping_list`; `--list <id|name>`
picks another one (`f kitchenowl lists`).

## Raw escape hatch

The instance publishes its own route list at `/api/openapi` (78 paths in the
version measured). Paths below are relative to `/api`; the leading `/api` is
added if omitted.

```
f kitchenowl GET /household
f kitchenowl GET /household/1/shoppinglist
f kitchenowl POST /shoppinglist/1/item '{"item_id":663}'
f kitchenowl DELETE /item/663
```

The KitchenOwl router is method- and prefix-specific: household-scoped
blueprints are mounted under `/api/household/<id>/…` (items, recipes, planner,
categories, tags, expense), while `/api/shoppinglist/<id>/…`, `/api/item/<id>`,
`/api/recipe/<id>` and `/api/household` are not. `GET /api/shoppinglist/<id>`
answers 405 (the list collection lives under the household). `--json` prints
one JSON document and exits 0 even when the answer is "nothing".

## Skipped on purpose

- `plan --day <0..6>`: upstream accepts a weekday int on the write path; the
  date forms above cover it and map to `cooking_date` (epoch ms, UTC midnight).
- Recipe create/edit/delete, expenses, balances, reports, photo upload, the
  onboarding and account-management endpoints: not covered here - list routes
  with `f kitchenowl GET /api/openapi` and call them with `f kitchenowl raw`.
- Live updates: upstream pushes them over socket.io, which this uck does not
  speak. Re-run the command.
