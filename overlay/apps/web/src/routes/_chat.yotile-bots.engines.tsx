import { createFileRoute } from "@tanstack/react-router";
import { EnginesPage, systemSettingsSearch } from "../yotile-bots/EnginesPage";

export const Route = createFileRoute("/_chat/yotile-bots/engines")({
  validateSearch: systemSettingsSearch,
  component: EnginesPage,
});
