### Fixed

- **Compaction rule pins: a rule now reaches its pin in more cases, and the pin screen reads every reason.** A `Rule:` item after ten other items, or near the length cap only because of its label, now becomes a pin. A plain copy of a rule pin, in the same or a later compaction, adds no second row. An empty `Rule:` item and `Rule: **none**` are dropped. The pin screen now checks every pattern a rule matches, so hidden characters behind an allowed phrase block the pin, and a rule that asks to send secrets or pipe a download into a shell pins only when it forbids that act.
