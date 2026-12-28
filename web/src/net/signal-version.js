// Inner signaling capability version. Offers and answers must carry a matching
// marker, and peers advertise it before negotiation so an older page fails
// clearly instead of waiting for candidates that will never arrive.
export const SIGNAL_CAPABILITY_VERSION = 1;
export const SIGNAL_CAPABILITY_TYPE = 'cap';
