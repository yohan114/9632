import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { workshopRequest } from './workshopClient';

export function useFuelQuery<T>(path: string, params: Record<string, string | number> = {}, enabled = true) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== '') search.set(key, String(value));
  }
  return useQuery({
    queryKey: ['fuel', path, search.toString()],
    queryFn: ({ signal }) => workshopRequest<T>(`/api/fuel/${path}?${search}`, { signal }),
    enabled,
  });
}

export function useFuelMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ path, body, key }: { path: string; body: object; key: string }) =>
      workshopRequest<unknown>(`/api/fuel/${path}`, {
        method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(body),
      }),
    onSuccess: async () => {
      await Promise.all(['fuel', 'workshop-dashboard', 'dashboard', 'assets'].map((key) => client.invalidateQueries({ queryKey: [key] })));
    },
  });
}
