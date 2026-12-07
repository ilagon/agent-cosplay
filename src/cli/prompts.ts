import * as clack from "@clack/prompts";

export interface PromptOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

export interface PromptAdapter {
  intro(title: string): void;
  outro(message: string): void;
  note(message: string, title?: string): void;
  cancel(message: string): void;
  logInfo(message: string): void;
  logWarn(message: string): void;
  logError(message: string): void;
  select<T extends string>(options: {
    message: string;
    options: readonly PromptOption<T>[];
    initialValue?: T;
  }): Promise<T | symbol>;
  multiselect<T extends string>(options: {
    message: string;
    options: readonly PromptOption<T>[];
    initialValues?: readonly T[];
    required?: boolean;
  }): Promise<T[] | symbol>;
  confirm(options: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  isCancel(value: unknown): value is symbol;
}

export function createClackPromptAdapter(): PromptAdapter {
  return {
    intro(title) {
      clack.intro(title);
    },
    outro(message) {
      clack.outro(message);
    },
    note(message, title) {
      clack.note(message, title);
    },
    cancel(message) {
      clack.cancel(message);
    },
    logInfo(message) {
      clack.log.info(message);
    },
    logWarn(message) {
      clack.log.warn(message);
    },
    logError(message) {
      clack.log.error(message);
    },
    async select<T extends string>(options: {
      message: string;
      options: readonly PromptOption<T>[];
      initialValue?: T;
    }) {
      return clack.select<T>({
        message: options.message,
        options: options.options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.hint !== undefined ? { hint: opt.hint } : {}),
        })) as clack.Option<T>[],
        ...(options.initialValue !== undefined ? { initialValue: options.initialValue } : {}),
      });
    },
    async multiselect<T extends string>(options: {
      message: string;
      options: readonly PromptOption<T>[];
      initialValues?: readonly T[];
      required?: boolean;
    }) {
      return clack.multiselect<T>({
        message: options.message,
        options: options.options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.hint !== undefined ? { hint: opt.hint } : {}),
        })) as clack.Option<T>[],
        ...(options.initialValues !== undefined
          ? { initialValues: [...options.initialValues] }
          : {}),
        ...(options.required !== undefined ? { required: options.required } : {}),
      });
    },
    async confirm(options) {
      return clack.confirm({
        message: options.message,
        ...(options.initialValue !== undefined ? { initialValue: options.initialValue } : {}),
      });
    },
    isCancel(value: unknown): value is symbol {
      return clack.isCancel(value);
    },
  };
}

export function isInteractiveTty(
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY);
}
