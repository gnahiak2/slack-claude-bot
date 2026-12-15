/**
 * Slack Block Kit limits, checked in code.
 *
 * The numbers come from Slack's Block Kit reference (docs.slack.dev):
 *
 *  - text object `text`: 1-3000 characters (both `plain_text` and `mrkdwn`)
 *  - header block text: 1-150
 *  - section `text`: 1-3000; `fields`: at most 10, each at most 2000
 *  - context: at most 10 elements, each at most 3000 characters
 *  - actions: at most 25 elements; button/option `text` at most 75
 *  - input block `label`/`hint`: at most 2000; `optional` belongs to the block,
 *    never to its element; plain_text_input `max_length`/`min_length` 1-3000 /
 *    0-3000 and `placeholder` at most 150
 *  - radio_buttons/checkboxes: at most 10 options; static_select: at most 100
 *  - `block_id` and `action_id`: at most 255
 *  - message: at most 50 blocks, `text` at most 40000
 *  - modal view: at most 100 blocks, title/submit/close at most 24,
 *    `private_metadata` at most 3000, `callback_id` at most 255; `submit` is
 *    required when an input block is present
 *  - Home view: at most 100 blocks, `private_metadata` at most 3000
 *
 * `validateBlocks`/`validateView` return a list of human-readable problems, so
 * tests can assert that every card, modal and the Home view fit at their
 * maximum sizes. Nothing here throws: callers decide.
 */

import type { types } from "@slack/bolt";

export const TEXT_MAX = 3000;
export const HEADER_TEXT_MAX = 150;
export const SECTION_FIELDS_MAX = 10;
export const SECTION_FIELD_TEXT_MAX = 2000;
export const CONTEXT_ELEMENTS_MAX = 10;
export const ACTIONS_ELEMENTS_MAX = 25;
export const BUTTON_TEXT_MAX = 75;
export const OPTION_TEXT_MAX = 75;
export const OPTION_VALUE_MAX = 150;
export const INPUT_LABEL_MAX = 2000;
export const INPUT_HINT_MAX = 2000;
export const PLAIN_TEXT_MIN_LENGTH_MIN = 0;
export const PLAIN_TEXT_MAX_LENGTH_MIN = 1;
export const PLAIN_TEXT_MAX_LENGTH_MAX = 3000;
export const PLACEHOLDER_MAX = 150;
export const RADIO_CHECKBOX_OPTIONS_MAX = 10;
export const STATIC_SELECT_OPTIONS_MAX = 100;
export const ID_MAX = 255;
export const MESSAGE_BLOCKS_MAX = 50;
export const MESSAGE_TEXT_MAX = 40_000;
export const VIEW_BLOCKS_MAX = 100;
export const VIEW_TITLE_MAX = 24;
export const VIEW_METADATA_MAX = 3000;
export const VIEW_CALLBACK_MAX = 255;

export type BlockSurface = "message" | "modal" | "home";

type Loose = Record<string, unknown>;

function asRecord(value: unknown): Loose | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Loose)
    : null;
}

function textProblems(value: unknown, path: string, max: number): string[] {
  const record = asRecord(value);
  if (record === null) return [`${path}: text object is missing`];
  const problems: string[] = [];
  const type = record.type;
  if (type !== "plain_text" && type !== "mrkdwn") {
    problems.push(`${path}: text type must be plain_text or mrkdwn`);
  }
  const text = record.text;
  if (typeof text !== "string") {
    problems.push(`${path}: text must be a string`);
  } else {
    if (text.length === 0) problems.push(`${path}: text must not be empty`);
    if (text.length > max) problems.push(`${path}: text is ${text.length} > ${max} characters`);
  }
  return problems;
}

function idProblems(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return [`${path}: id must be a string`];
  if (value.length === 0) return [`${path}: id must not be empty`];
  if (value.length > ID_MAX) return [`${path}: id is ${value.length} > ${ID_MAX} characters`];
  return [];
}

function optionProblems(
  options: unknown,
  path: string,
  maxOptions: number,
): string[] {
  if (!Array.isArray(options)) return [`${path}: options must be an array`];
  const problems: string[] = [];
  if (options.length === 0) problems.push(`${path}: needs at least one option`);
  if (options.length > maxOptions) {
    problems.push(`${path}: ${options.length} options > ${maxOptions}`);
  }
  options.forEach((option, index) => {
    const record = asRecord(option);
    const at = `${path}[${index}]`;
    if (record === null) {
      problems.push(`${at}: option must be an object`);
      return;
    }
    problems.push(...textProblems(record.text, `${at}.text`, OPTION_TEXT_MAX));
    if (typeof record.value !== "string") {
      problems.push(`${at}.value: must be a string`);
    } else if (record.value.length === 0) {
      problems.push(`${at}.value: must not be empty`);
    } else if (record.value.length > OPTION_VALUE_MAX) {
      problems.push(`${at}.value: ${record.value.length} > ${OPTION_VALUE_MAX} characters`);
    }
  });
  return problems;
}

function elementProblems(value: unknown, path: string): string[] {
  const element = asRecord(value);
  if (element === null) return [`${path}: element must be an object`];
  const problems: string[] = [];
  problems.push(...idProblems(element.action_id, `${path}.action_id`));

  // `optional` is a *block* field (Slack input block reference). Finding it on
  // an element means a modal will be rejected or the option silently ignored.
  if ("optional" in element) {
    problems.push(`${path}: 'optional' belongs on the input block, not its element`);
  }

  const type = element.type;
  if (type === "plain_text_input") {
    const max = element.max_length;
    if (max !== undefined) {
      if (typeof max !== "number" || !Number.isInteger(max)) {
        problems.push(`${path}.max_length: must be an integer`);
      } else if (max < PLAIN_TEXT_MAX_LENGTH_MIN || max > PLAIN_TEXT_MAX_LENGTH_MAX) {
        problems.push(
          `${path}.max_length: ${max} is outside ${PLAIN_TEXT_MAX_LENGTH_MIN}-${PLAIN_TEXT_MAX_LENGTH_MAX}`,
        );
      }
    }
    const min = element.min_length;
    if (min !== undefined) {
      if (typeof min !== "number" || !Number.isInteger(min)) {
        problems.push(`${path}.min_length: must be an integer`);
      } else if (min < PLAIN_TEXT_MIN_LENGTH_MIN || min > PLAIN_TEXT_MAX_LENGTH_MAX) {
        problems.push(
          `${path}.min_length: ${min} is outside ${PLAIN_TEXT_MIN_LENGTH_MIN}-${PLAIN_TEXT_MAX_LENGTH_MAX}`,
        );
      }
    }
    if (typeof min === "number" && typeof max === "number" && min > max) {
      problems.push(`${path}: min_length is greater than max_length`);
    }
    if (element.placeholder !== undefined) {
      problems.push(...textProblems(element.placeholder, `${path}.placeholder`, PLACEHOLDER_MAX));
    }
    return problems;
  }

  if (type === "checkboxes" || type === "radio_buttons") {
    problems.push(
      ...optionProblems(element.options, `${path}.options`, RADIO_CHECKBOX_OPTIONS_MAX),
    );
    return problems;
  }

  if (type === "static_select" || type === "multi_static_select") {
    problems.push(
      ...optionProblems(element.options, `${path}.options`, STATIC_SELECT_OPTIONS_MAX),
    );
    return problems;
  }

  if (type === "button" || type === "overflow") {
    if (element.text !== undefined) {
      problems.push(...textProblems(element.text, `${path}.text`, BUTTON_TEXT_MAX));
    }
    return problems;
  }

  return problems;
}

function blockProblems(value: unknown, path: string, surface: BlockSurface): string[] {
  const block = asRecord(value);
  if (block === null) return [`${path}: block must be an object`];
  const problems: string[] = [];
  problems.push(...idProblems(block.block_id, `${path}.block_id`));

  switch (block.type) {
    case "section": {
      if (block.text !== undefined) {
        problems.push(...textProblems(block.text, `${path}.text`, TEXT_MAX));
      }
      const fields = block.fields;
      if (fields !== undefined) {
        if (!Array.isArray(fields)) {
          problems.push(`${path}.fields: must be an array`);
        } else {
          if (fields.length > SECTION_FIELDS_MAX) {
            problems.push(`${path}.fields: ${fields.length} > ${SECTION_FIELDS_MAX}`);
          }
          fields.forEach((field, index) => {
            problems.push(
              ...textProblems(field, `${path}.fields[${index}]`, SECTION_FIELD_TEXT_MAX),
            );
          });
        }
      }
      if (block.text === undefined && fields === undefined) {
        problems.push(`${path}: section needs text or fields`);
      }
      if (block.accessory !== undefined) {
        problems.push(...elementProblems(block.accessory, `${path}.accessory`));
      }
      return problems;
    }
    case "header":
      return [...problems, ...textProblems(block.text, `${path}.text`, HEADER_TEXT_MAX)];
    case "context": {
      const elements = block.elements;
      if (!Array.isArray(elements)) {
        problems.push(`${path}.elements: must be an array`);
        return problems;
      }
      if (elements.length === 0) problems.push(`${path}.elements: must not be empty`);
      if (elements.length > CONTEXT_ELEMENTS_MAX) {
        problems.push(`${path}.elements: ${elements.length} > ${CONTEXT_ELEMENTS_MAX}`);
      }
      elements.forEach((element, index) => {
        const record = asRecord(element);
        if (record !== null && record.type === "image") return;
        problems.push(...textProblems(element, `${path}.elements[${index}]`, TEXT_MAX));
      });
      return problems;
    }
    case "actions": {
      const elements = block.elements;
      if (!Array.isArray(elements)) {
        problems.push(`${path}.elements: must be an array`);
        return problems;
      }
      if (elements.length === 0) problems.push(`${path}.elements: must not be empty`);
      if (elements.length > ACTIONS_ELEMENTS_MAX) {
        problems.push(`${path}.elements: ${elements.length} > ${ACTIONS_ELEMENTS_MAX}`);
      }
      elements.forEach((element, index) => {
        problems.push(...elementProblems(element, `${path}.elements[${index}]`));
      });
      return problems;
    }
    case "input": {
      problems.push(...textProblems(block.label, `${path}.label`, INPUT_LABEL_MAX));
      if (block.hint !== undefined) {
        problems.push(...textProblems(block.hint, `${path}.hint`, INPUT_HINT_MAX));
      }
      if (block.optional !== undefined && typeof block.optional !== "boolean") {
        problems.push(`${path}.optional: must be a boolean`);
      }
      if (block.dispatch_action !== undefined && typeof block.dispatch_action !== "boolean") {
        problems.push(`${path}.dispatch_action: must be a boolean`);
      }
      problems.push(...elementProblems(block.element, `${path}.element`));
      if (surface === "modal" && typeof block.block_id !== "string") {
        problems.push(`${path}: modal input blocks need a block_id for error responses`);
      }
      return problems;
    }
    default:
      return problems;
  }
}

export function validateBlocks(
  blocks: unknown,
  options: { surface?: BlockSurface; path?: string } = {},
): string[] {
  const surface = options.surface ?? "message";
  const path = options.path ?? "blocks";
  if (!Array.isArray(blocks)) return [`${path}: must be an array`];
  const problems: string[] = [];
  const max = surface === "message" ? MESSAGE_BLOCKS_MAX : VIEW_BLOCKS_MAX;
  if (blocks.length > max) problems.push(`${path}: ${blocks.length} blocks > ${max}`);
  blocks.forEach((block, index) => {
    problems.push(...blockProblems(block, `${path}[${index}]`, surface));
  });
  return problems;
}

/** Validate a `types.ModalView` (or any modal-shaped object). */
export function validateModalView(view: unknown): string[] {
  const record = asRecord(view);
  if (record === null) return ["view: must be an object"];
  const problems: string[] = [];
  if (record.type !== "modal") problems.push("view.type: must be modal");
  problems.push(...textProblems(record.title, "view.title", VIEW_TITLE_MAX));
  if (record.submit !== undefined) {
    problems.push(...textProblems(record.submit, "view.submit", VIEW_TITLE_MAX));
  }
  if (record.close !== undefined) {
    problems.push(...textProblems(record.close, "view.close", VIEW_TITLE_MAX));
  }
  if (record.private_metadata !== undefined) {
    if (typeof record.private_metadata !== "string") {
      problems.push("view.private_metadata: must be a string");
    } else if (record.private_metadata.length > VIEW_METADATA_MAX) {
      problems.push(
        `view.private_metadata: ${record.private_metadata.length} > ${VIEW_METADATA_MAX} characters`,
      );
    }
  }
  if (record.callback_id !== undefined) {
    problems.push(...idProblems(record.callback_id, "view.callback_id"));
  }
  const blocks = record.blocks;
  problems.push(...validateBlocks(blocks, { surface: "modal", path: "view.blocks" }));
  if (Array.isArray(blocks)) {
    const hasInput = blocks.some((block) => asRecord(block)?.type === "input");
    if (hasInput && record.submit === undefined) {
      problems.push("view.submit: required when the view contains input blocks");
    }
  }
  return problems;
}

/** Validate a Home tab view (`views.publish`). */
export function validateHomeView(view: unknown): string[] {
  const record = asRecord(view);
  if (record === null) return ["view: must be an object"];
  const problems: string[] = [];
  if (record.type !== "home") problems.push("view.type: must be home");
  if (record.private_metadata !== undefined) {
    if (typeof record.private_metadata !== "string") {
      problems.push("view.private_metadata: must be a string");
    } else if (record.private_metadata.length > VIEW_METADATA_MAX) {
      problems.push(
        `view.private_metadata: ${record.private_metadata.length} > ${VIEW_METADATA_MAX} characters`,
      );
    }
  }
  if (record.callback_id !== undefined) {
    problems.push(...idProblems(record.callback_id, "view.callback_id"));
  }
  problems.push(...validateBlocks(record.blocks, { surface: "home", path: "view.blocks" }));
  return problems;
}

/** Validate a message's `text` + `blocks` (chat.postMessage). */
export function validateMessage(message: {
  text?: string;
  blocks?: unknown;
}): string[] {
  const problems: string[] = [];
  if (message.text !== undefined) {
    if (typeof message.text !== "string") problems.push("message.text: must be a string");
    else if (message.text.length > MESSAGE_TEXT_MAX) {
      problems.push(`message.text: ${message.text.length} > ${MESSAGE_TEXT_MAX} characters`);
    }
  }
  if (message.blocks !== undefined) {
    problems.push(...validateBlocks(message.blocks, { surface: "message" }));
  }
  return problems;
}

/** Convenience for tests: the blocks of a `types.KnownBlock[]` array. */
export function knownBlocks(blocks: unknown): types.KnownBlock[] {
  return Array.isArray(blocks) ? (blocks as types.KnownBlock[]) : [];
}
