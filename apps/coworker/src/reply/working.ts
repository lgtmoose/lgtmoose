import { STOP_ACTION_ID } from "../chat/slack/index.js";

/** A Slack `chat.postMessage` body for the message a turn shows while it works. */
export interface WorkingMessage {
  readonly text: string;
  readonly blocks: readonly [
    {
      readonly type: "section";
      readonly text: { readonly type: "mrkdwn"; readonly text: string; readonly verbatim: true };
    },
    {
      readonly type: "actions";
      readonly elements: readonly [
        {
          readonly type: "button";
          readonly action_id: typeof STOP_ACTION_ID;
          readonly text: { readonly type: "plain_text"; readonly text: "Stop" };
          readonly value: string;
        },
      ];
    },
  ];
}

export const WORKING_TEXT = "_Working on it…_";

/**
 * The message a turn posts in the thread when it starts (NIC-1423), with the stop button. The
 * button's value is the `messageId` of the turn it stops, as `readSlackInteraction` reads it. The
 * finished reply replaces this message, which removes the button.
 */
export function workingMessage(messageId: string): WorkingMessage {
  return {
    text: WORKING_TEXT,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: WORKING_TEXT, verbatim: true } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: STOP_ACTION_ID,
            text: { type: "plain_text", text: "Stop" },
            value: messageId,
          },
        ],
      },
    ],
  };
}
