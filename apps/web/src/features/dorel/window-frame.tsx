import type { Conversation } from "./conversations";
import type { ReactNode } from "react";
import { createContext, use } from "react";
import { useBreakpoint } from "@reactive-resume/ui/hooks/use-breakpoint";
import { useDorelPanel } from "./store";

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

/** For a link in the panel to the page behind it: on a phone the panel covers that page, so following one closes it. */
export function useShowPage() {
	const frame = use(WindowFrameContext);
	const breakpoint = useBreakpoint();
	return () => {
		if (!frame && breakpoint === "mobile") useDorelPanel.setState({ open: false });
	};
}
