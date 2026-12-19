export const TEST_WORKBOOK_ID_PREFIX = "test-";

export const TEST_NUMBER_FLOOR = 900000;

export function isTestWorkbookId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(TEST_WORKBOOK_ID_PREFIX);
}
