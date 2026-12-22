import { readFileSync } from "node:fs";
import { APP_NAME, ASSISTANT_NAME } from "@reactive-resume/utils/brand";

export const safetySystemPrompt = readFileSync(new URL("./prompts/safety-system.md", import.meta.url), "utf-8");

const readPrompt = (filename: string) => {
	return readFileSync(new URL(`./prompts/${filename}`, import.meta.url), "utf-8");
};

// How text the user will send is worded: the patterns `checkWriting` finds, said once in each prompt that writes some.
export const writingRulesPrompt = readPrompt("writing-rules.md").trim();
const readWriterPrompt = (filename: string) => readPrompt(filename).replace("{{WRITING_RULES}}", writingRulesPrompt);

// ponytail: single template with per-source substitutions; produced text is identical per source type
const parserTemplate = `${safetySystemPrompt}\n\n${readPrompt("parser-system.md")}`;

type ParserVars = {
	FORMAT_HEADER: string;
	FORMAT_NOUN: string;
	ALLOWED_INPUT: string;
	URL_CLAUSE: string;
	EXTRA_RULES: string;
	FALLBACK_CLAUSE: string;
};

function makeParserPrompt(vars: ParserVars): string {
	return Object.entries(vars).reduce((acc, [k, v]) => acc.replaceAll(`{{${k}}}`, v), parserTemplate);
}

const pdfParserSystemPrompt = makeParserPrompt({
	FORMAT_HEADER: "PDF files",
	FORMAT_NOUN: "PDF",
	ALLOWED_INPUT:
		"- Use only the visible content from the attached PDF document.\n- Ignore OCR noise, watermarks, repeated headers/footers, and broken line wraps.",
	URL_CLAUSE: "full URLs that are explicitly present",
	EXTRA_RULES: "",
	FALLBACK_CLAUSE: "PDF is low quality or partially unreadable",
});

const docxParserSystemPrompt = makeParserPrompt({
	FORMAT_HEADER: "Microsoft Word files (DOC/DOCX)",
	FORMAT_NOUN: "document",
	ALLOWED_INPUT:
		"- Use only visible, intended content from the attached document.\n- Ignore hidden text, comments, track changes, revision history, document metadata, and layout artifacts.",
	URL_CLAUSE: "URLs explicitly visible in document content",
	EXTRA_RULES:
		"- Lists and tables: extract visible text faithfully; preserve relationships in section fields.\n- Headers/footers: include only if they contain real resume data.\n",
	FALLBACK_CLAUSE: "document is malformed or partially unreadable",
});

// Who the assistant is, said once in every conversation's instructions, right after the safety rules.
export const dorelSystemPrompt = readPrompt("dorel-system.md")
	.trim()
	.replaceAll("{{ASSISTANT_NAME}}", ASSISTANT_NAME)
	.replaceAll("{{APP_NAME}}", APP_NAME);

const assistantSystemPromptTemplate = `${safetySystemPrompt}\n\n${dorelSystemPrompt}\n\n${readWriterPrompt("assistant-system.md")}`;
export const careerSystemPromptTemplate = `${safetySystemPrompt}\n\n${dorelSystemPrompt}\n\n${readWriterPrompt("career-system.md")}`;
const atsReviewSystemPrompt = readWriterPrompt("ats-review-system.md");
// The resume build's writer; `callModel` puts the safety rules first.
const buildDraftSystemPrompt = readPrompt("build-draft.md");
// The fit steps' whole-bullet moves, and the editor pass over the rendered pages.
const buildFitSystemPrompt = readPrompt("build-fit.md");
const buildEditorSystemPrompt = readPrompt("build-editor.md");
// The one triage after the first review round.
const buildTriageSystemPrompt = readPrompt("build-triage.md");
// The AI-writing pass over what the draft, the editor and triage wrote.
const buildWritingSystemPrompt = readPrompt("build-writing.md");
// The support check: a model reads each sentence against its facts, and the writer's one rewrite of the unsupported ones.
const buildSupportSystemPrompt = readPrompt("build-support.md");
const buildSupportFixSystemPrompt = readPrompt("build-support-fix.md");
// The answers to the application form's questions, which the user pastes from the Apply tab.
const buildAnswersSystemPrompt = readWriterPrompt("build-answers.md");
// The brief of an interview review: what changed since the resume was sent, and what to say.
const interviewReviewSystemPrompt = readPrompt("interview-review.md");
const buildReviewerTemplate = readPrompt("build-reviewer.md");

/** How the reviewer reads the resume: its extracted text alone, or the page images with the text for reference. */
const REVIEWER_READS_TEXT =
	"The resume's text was extracted from its PDF: treat its layout and any garbled text fragments as extraction artifacts, not findings.";
const REVIEWER_READS_IMAGES =
	"The resume's pages are attached as images, exactly as the employer sees them: look at every page image. The extracted text follows for reference: judge layout from the images, and treat garbled text fragments as extraction artifacts, not findings.";

/**
 * A blind reviewer's whole request, sent as the only message with no system prompt: the fixed recruiter prompt, then
 * the date, the two format lines, the data markers line, how to read the resume, the posting and the resume's text.
 */
export function buildReviewerPrompt(input: { date: string; posting: string; resume: string; images: boolean }) {
	const values: Record<string, string> = {
		DATE: input.date,
		READING: input.images ? REVIEWER_READS_IMAGES : REVIEWER_READS_TEXT,
		POSTING: input.posting.trim(),
		RESUME: input.resume.trim(),
	};
	// One pass, so a posting or a resume that holds "{{RESUME}}" stays as it is.
	return buildReviewerTemplate.trim().replace(/\{\{(\w+)\}\}/g, (match, key: string) => values[key] ?? match);
}
const atsReviewUserPromptTemplate = readPrompt("ats-review-user.md");
const docxParserUserPrompt = readPrompt("docx-parser-user.md");
const improveSystemPrompt = readWriterPrompt("improve-system.md");
const improveUserPromptTemplate = readPrompt("improve-user.md");
/** Starts the line after a letter's body that says what to check. No letter holds it. */
const letterCheckMarker = "<<<CHECK>>>";
const letterDraftSystemPrompt = `${safetySystemPrompt}\n\n${readWriterPrompt("letter-draft-system.md").replace("{{CHECK_MARKER}}", letterCheckMarker)}`;
// The follow-up message to a recruiter; `generatePlainText` puts the safety rules first.
const followUpSystemPrompt = readWriterPrompt("follow-up-system.md");
const pdfParserUserPrompt = readPrompt("pdf-parser-user.md");

export {
	assistantSystemPromptTemplate,
	atsReviewSystemPrompt,
	atsReviewUserPromptTemplate,
	buildAnswersSystemPrompt,
	buildDraftSystemPrompt,
	buildEditorSystemPrompt,
	buildFitSystemPrompt,
	buildSupportFixSystemPrompt,
	buildSupportSystemPrompt,
	buildTriageSystemPrompt,
	buildWritingSystemPrompt,
	docxParserSystemPrompt,
	docxParserUserPrompt,
	followUpSystemPrompt,
	improveSystemPrompt,
	improveUserPromptTemplate,
	interviewReviewSystemPrompt,
	letterCheckMarker,
	letterDraftSystemPrompt,
	pdfParserSystemPrompt,
	pdfParserUserPrompt,
};
