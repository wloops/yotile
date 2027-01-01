import { createFileRoute } from "@tanstack/react-router";
import { BotPage } from "../yotile-bots/BotPage";

export const Route = createFileRoute("/_chat/yotile-bot/$botId")({
  validateSearch: (raw: Record<string, unknown>): { routine?: string } =>
    typeof raw.routine === "string" && /^[a-f0-9-]{36}$/.test(raw.routine) ? { routine: raw.routine } : {},
  component: function BotManagementRoute() {
    const { botId } = Route.useParams();
    const { routine } = Route.useSearch();
    const navigate = Route.useNavigate();
    return <BotPage key={botId} botId={botId} routineId={routine} clearRoutine={() => void navigate({ search: {}, replace: true })} />;
  },
});
