import type { Conversation } from "./conversations";
import type { ReactNode } from "react";
import { createContext } from "react";

type WindowFrame = {
	actions: ReactNode;
	banner: ReactNode;
	list: ReactNode;
	openDocument: (thread: Conversation) => void;
};
export const WindowFrameContext = createContext<WindowFrame | null>(null);
