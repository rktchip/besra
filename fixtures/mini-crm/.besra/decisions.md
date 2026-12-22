---
status: accepted
summary: Store deal amounts in integer cents (amount_cents) across all layers.
applies_to: [Deal, DealService]
---

# Decision: Integer Cents for Deal Amounts

Store deal amounts in integer cents (`amount_cents`) across SQL, PHP, TS, and Android to prevent float rounding drift.
