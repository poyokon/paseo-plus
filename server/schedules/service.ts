import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readSchedules, watchSchedules } from "../../shared/schedules";
import {
  createScheduleCollector,
  type ScheduleCollector,
  type ScheduleCollectorOptions,
} from "./collector";

export interface RegisterSchedulesOptions extends ScheduleCollectorOptions {
  collector?: ScheduleCollector;
}

export function registerSchedules(
  server: PluginServerContext,
  options: RegisterSchedulesOptions = {},
): () => Promise<void> {
  const collector = options.collector ?? createScheduleCollector(options);

  server.handle(readSchedules, (input) =>
    collector.readNow({ resetBaseline: input.resetBaseline === true }),
  );
  server.handle(watchSchedules, (input, { push, signal }) => {
    collector.subscribe(push, signal, {
      forceRefresh: input.generation !== undefined && input.generation > 0,
    });
  });

  return () => collector.close();
}
