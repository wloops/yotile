import { createFileRoute } from "@tanstack/react-router";
import { RoomPage } from "../yotile-bots/RoomPage";

export const Route = createFileRoute("/_chat/yotile-room/$roomId")({
  component: function BotRoomRoute() {
    const { roomId } = Route.useParams();
    return <RoomPage key={roomId} roomId={roomId} />;
  },
});
