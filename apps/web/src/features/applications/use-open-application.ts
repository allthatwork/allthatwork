import type { ApplicationSummary } from "./types";
import { useState } from "react";

type OpenApplicationOptions = {
	/** Whether List shows Split now. */
	split: boolean;
	/** The rows Split shows. */
	visible: readonly ApplicationSummary[];
	/** Every application loaded so far. */
	applications: readonly ApplicationSummary[] | undefined;
	/** Opens the details sheet. */
	openSheet: (id: string) => void;
};

/**
 * Where an application opened from a link, a reminder or a just-saved job goes: beside the Split list when the list
 * shows it, else the sheet, filters untouched. A request lasts only while Split shows, so switching views and back
 * never reopens a role the user left; a job just saved waits until the list has it.
 */
export function useOpenApplication({ split, visible, applications, openSheet }: OpenApplicationOptions) {
	const [request, setRequest] = useState<{ id: string } | null>(null);
	const [pending, setPending] = useState<string | null>(null);
	if (!split && request) setRequest(null);
	const open = (id: string) => {
		if (split && visible.some((application) => application.id === id)) setRequest({ id });
		else openSheet(id);
	};
	if (pending && applications?.some((application) => application.id === pending)) {
		setPending(null);
		open(pending);
	}
	return { request, open, openWhenListed: setPending };
}
