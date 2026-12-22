import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { estimateTerms, type EstimateTerms } from "../utils";

/** Shared Estimate/Quote terminology (audit A.6): every Office label for
 *  a quote follows settings.convertToQuote, like the phone's estimateTerms(). */
export function useTerms(): EstimateTerms {
  const q = useQuery({ queryKey: ["settings-company"], queryFn: () => api.getSettings({}), staleTime: 60_000, retry: false });
  return estimateTerms(q.data?.convertToQuote);
}
