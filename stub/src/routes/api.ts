import { Router, Request, Response, NextFunction } from 'express';

const router = Router();

// In-memory reservation store
type Reservation = {
  id: string;
  name: string;
  date: string;
  partySize: number;
  notes?: string;
};

const reservations: Reservation[] = [];

// Health check/root
router.get('/', (req: Request, res: Response, next: NextFunction) => {
  res.json({ message: 'API is working' });
});

// List reservations
router.get('/reservations', (req: Request, res: Response) => {
  res.json({ items: reservations });
});

// Create reservation
router.post('/reservations', (req: Request, res: Response) => {
  const { name, date, partySize, notes } = req.body ?? {};

  // Basic validation
  const errors: string[] = [];
  if (!name || typeof name !== 'string') errors.push('name is required (string)');
  if (!date || typeof date !== 'string') errors.push('date is required (ISO string)');
  if (partySize === undefined || typeof partySize !== 'number' || partySize <= 0)
    errors.push('partySize is required (number > 0)');

  // Validate ISO date
  if (date && typeof date === 'string' && isNaN(Date.parse(date))) {
    errors.push('date must be a valid ISO 8601 date-time string');
  }

  if (errors.length) {
    return res.status(400).json({ error: 'Invalid request body', details: errors });
  }

  const reservation: Reservation = {
    id: (Date.now() + Math.random()).toString(36),
    name,
    date: new Date(date).toISOString(),
    partySize,
    notes,
  };

  reservations.push(reservation);
  res.status(201).json(reservation);
});

export type { Reservation };
export default router;
