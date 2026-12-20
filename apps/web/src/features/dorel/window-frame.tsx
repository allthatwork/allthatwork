import type { Conversation } from "./conversations";
import type { ReactNode } from "react";
import { createContext } from "react";

type WindowFrame = {
	actions: ReactNode;
	choose: (id: string) => void;
	banner: ReactNode;
	list: ReactNode;
	/** A selected conversation is open beside a different main-window subject. */
	manual:
		| { selectedName: string | null | undefined; label: ReactNode; open: () => void; back: (() => void) | null }
		| undefined;
	openDocument: (thread: Conversation) => void;
};
export const WindowFrameContext = createContext<WindowFrame | null>(null);
