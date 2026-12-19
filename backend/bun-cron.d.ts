export {};

declare module "bun" {
    export interface CronJob {
        readonly cron: string;
        stop(): void;
        ref(): void;
        unref(): void;
    }

    export interface CronOptions {
        tz?: string;
    }

    export interface CronFunction {
        (expression: string, handler: () => void | Promise<void>, options?: CronOptions): CronJob;
        parse(expression: string, from?: Date | number, options?: CronOptions): Date | null;
    }

    export const cron: CronFunction;
}
