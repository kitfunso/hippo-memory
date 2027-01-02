"""Unrelated notes: history facts about a project, none of which states a rule, habit or layout."""
import random

WHO = ["Mara", "Deniz", "Priya", "Tom", "Ines", "Kofi", "Lena", "Ravi", "Sofia", "Yuto", "Nadia", "Owen", "Carla", "Femi", "Jonas",
       "Amira", "Hugo", "Wei", "Elif", "Marco"]
WHAT = ["login page", "nightly backup", "printer driver", "DNS record", "staging server", "search box", "password reset mail",
        "Docker image", "build cache", "TLS certificate", "payment sandbox", "mobile layout", "CSV upload", "cron host", "VPN profile",
        "demo account", "error dashboard", "font loader", "calendar sync", "PDF preview", "release tag", "webhook receiver",
        "image resizer", "signup form", "status badge", "proxy setting", "load test", "map widget", "audit export", "feature switch"]
DID = ["was slow", "broke", "was rebuilt", "was moved to the new host", "failed twice", "got a new owner", "was reviewed", "was paused",
       "came back after a restart", "timed out", "was reported by a customer", "needed more disk", "was renewed", "was measured",
       "showed a blank screen", "was rolled back", "was tried by the intern", "filled the log", "was demoed to the client", "was retired"]
WHEN = ["on Monday", "on Tuesday", "on Friday", "last week", "in March", "in April", "in May", "in June", "after the holiday",
        "during the move", "before the demo", "two sprints ago", "on release day", "at the end of the quarter", "this morning"]
WHY = ["because the disk was full", "because a token expired", "after a library update", "with no clear cause", "when traffic doubled",
       "after the router change", "because of a typo in a setting", "while nobody was watching", "after the laptop swap",
       "during an office power cut", "because two jobs ran at once", "after a browser update"]
SHAPE = ["The {what} {did} {when} {why}.", "{who} said the {what} {did} {when}.", "{when_c}, {who} looked at the {what} {why}.",
         "{who} asked about the {what} {when}; it {did} {why}.", "Ticket {n}: the {what} {did} {when}.",
         "{who} will write up why the {what} {did} {when}."]


def notes(count: int, seed: str) -> list[str]:
    rnd = random.Random(f"noise-{seed}")
    out: list[str] = []
    seen: set[str] = set()
    while len(out) < count:
        when = rnd.choice(WHEN)
        s = rnd.choice(SHAPE).format(who=rnd.choice(WHO), what=rnd.choice(WHAT), did=rnd.choice(DID), when=when,
                                     when_c=when[0].upper() + when[1:], why=rnd.choice(WHY), n=rnd.randint(100, 9999))
        if s not in seen:
            seen.add(s)
            out.append(s)
    return out
