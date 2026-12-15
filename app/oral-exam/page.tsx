import { OralExam } from "@/components/oral-exam";

export default async function OralExamPage({ searchParams }: { searchParams: Promise<{ source?: string }> }) {
	const { source } = await searchParams;
	return <OralExam initialSource={source} />;
}
