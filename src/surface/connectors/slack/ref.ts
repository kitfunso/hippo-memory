/** A Slack message's memory address, `slack://<team>/<channel>/<ts>`. */

/** What an earlier import wrote for the team when SLACK_TEAM_ID was unset. */
export const UNKNOWN_TEAM = 'T_UNKNOWN';

export const messageRef = (teamId: string, channelId: string, ts: string): string =>
  `slack://${teamId}/${channelId}/${ts}`;

/** Every address a stored row of the message can carry. An earlier version filed under the envelope's
 * `team_id`, which in a shared channel can be the other company's. */
export function messageRefs(teamId: string, sentTeam: string, channelId: string, ts: string) {
  return {
    artifactRef: messageRef(teamId, channelId, ts),
    legacyArtifactRef: messageRef(UNKNOWN_TEAM, channelId, ts),
    otherArtifactRefs: sentTeam === teamId ? [] : [messageRef(sentTeam, channelId, ts)],
  };
}
