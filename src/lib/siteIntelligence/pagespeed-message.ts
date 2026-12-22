export const PAGESPEED_FAILURE_REASONS = ['timeout', 'rate_limit', 'api_error', 'not_configured', 'network', 'unknown'] as const;
export type PageSpeedFailureReason = (typeof PAGESPEED_FAILURE_REASONS)[number];

export function pageSpeedUnavailableMessage(reason: PageSpeedFailureReason | undefined): string {
  switch (reason) {
    case 'timeout':
      return "Google's PageSpeed service took too long to answer. Re-run the analysis to try again.";
    case 'rate_limit':
      return "Google's PageSpeed service is limiting requests right now (too many requests). Wait a few minutes, then re-run the analysis.";
    case 'api_error':
      return "Google's PageSpeed service returned an error. Re-run the analysis to try again.";
    case 'not_configured':
      return 'PageSpeed is not set up on this server (the Google PageSpeed key is missing). Re-running will not help until it is added.';
    case 'network':
      return "We could not reach Google's PageSpeed service. Re-run the analysis to try again.";
    default:
      return "Google's PageSpeed service did not return scores. Re-run the analysis to try again.";
  }
}
