/** A Slack message's memory address, `slack://<team>/<channel>/<ts>`. */

/** What an earlier import wrote for the team when SLACK_TEAM_ID was unset. */
export const UNKNOWN_TEAM = 'T_UNKNOWN';

export const messageRef = (teamId: string, channelId: string, ts: string): string =>
  `slack://${teamId}/${channelId}/${ts}`;

/** Both addresses a stored row of the message can carry. */
export function messageRefs(teamId: string, channelId: string, ts: string) {
  return {
    artifactRef: messageRef(teamId, channelId, ts),
    legacyArtifactRef: messageRef(UNKNOWN_TEAM, channelId, ts),
  };
}
