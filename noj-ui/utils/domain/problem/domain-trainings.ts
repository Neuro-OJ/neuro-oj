import type { ContestProtectionRef } from '../../generated/core-domain-contracts.ts';
import type { DomainProblemReference, DomainProblemSummary } from './domain-problems.ts';
import type { DomainTrainingInput } from '../../generated/api-contracts.ts';
export type { DomainTrainingInput };
export interface DomainTrainingDetail {
  state?: 'draft' | 'published';
  id: string;
  domain_id: string;
  source_domain_id: string;
  source_domain_slug: string;
  title: string;
  description: string;
  revision: number;
  visibility: DomainTrainingInput['visibility'];
  can_edit: boolean;
  items: Array<
    DomainProblemReference & {
      binding_id: string | null;
      position: number;
      resource_available: boolean;
      contest_protection?: ContestProtectionRef[];
      can_read?: boolean;
      can_practice?: boolean;
      can_import: boolean;
    }
  >;
}
export type TrainingViewItem = DomainTrainingDetail['items'][number] & {
  title: string | null;
  kind: DomainProblemSummary['kind'] | null;
  progress: DomainProblemSummary['progress'];
  best_score?: number | null;
  summary_error: boolean;
};
export interface TrainingView {
  training: Omit<DomainTrainingDetail, 'items'>;
  items: TrainingViewItem[];
  page: number;
  per_page: number;
  total: number;
}
