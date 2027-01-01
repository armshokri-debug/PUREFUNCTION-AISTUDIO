/**
 * Group cross-client moves need the separately approved additive
 * `public.pf_move_workouts_between_clients` RPC. Leave unset/false in
 * Production until that SQL is installed and the owner approves activation;
 * the UI keeps cross-client moves single-workout while this is off.
 */
export const crossClientGroupMoveEnabled = import.meta.env.VITE_CROSS_CLIENT_MOVE_RPC === 'true';
