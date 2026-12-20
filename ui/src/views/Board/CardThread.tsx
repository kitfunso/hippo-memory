import type { CardComment } from "../../types.js";
import { ChatIcon } from "../../components/icons.js";
import { Stamp } from "./Stamp.js";

// A follow-up from the same author inside this window joins the message above it, as in chat apps.
const GROUP_MS = 5 * 60_000;

function joinsPrevious(c: CardComment, prev: CardComment | undefined): boolean {
  return prev !== undefined && prev.author === c.author && Date.parse(c.createdAt) - Date.parse(prev.createdAt) < GROUP_MS;
}

/** The card's messages as a chat thread, oldest first, so the newest sits next to the composer.
 * `comments` arrive newest first, as the server orders them. */
export function CardThread({ comments, now }: { comments: CardComment[]; now: number }) {
  const thread = [...comments].reverse();
  return (
    <section className={thread.length === 0 ? "cd-thread none" : "cd-thread"} aria-labelledby="cd-thread-h">
      <h3 id="cd-thread-h" className="cd-sec-h">
        Messages {thread.length > 0 && <span className="n">{thread.length}</span>}
      </h3>
      {thread.length === 0 ? (
        <div className="cd-empty">
          <ChatIcon size={20} />
          <p className="cd-empty-t">No messages yet</p>
          <p>Write to the agent on this card below.</p>
        </div>
      ) : (
        <ol className="cd-msgs">
          {thread.map((c, i) => {
            const cont = joinsPrevious(c, thread[i - 1]);
            return (
              <li key={c.id} className={cont ? "cd-msg cont" : "cd-msg"}>
                <span className="cd-av" aria-hidden="true">{cont ? "" : c.author.charAt(0)}</span>
                <div className="cd-msg-main">
                  <div className={cont ? "sr-only" : "cd-msg-h"}>
                    <span className="cd-msg-a">{c.author}</span>
                    <Stamp iso={c.createdAt} now={now} />
                  </div>
                  <p className="cd-msg-t">{c.body}</p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
