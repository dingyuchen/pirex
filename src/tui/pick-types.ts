/** A searchable transcript target. Item identity survives label and layout changes. */
export interface PickEntry {
	item: object;
	label: string;
	detail?: string;
	keywords?: string;
	tool?: boolean;
}
