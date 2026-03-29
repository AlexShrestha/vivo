// Serverless API route for VIVO waitlist signup
export default function handler(req, res) {
  // Only accept POST requests
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email } = req.body;

  // Validate email
  if (!email || !email.match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  // In production, you would:
  // 1. Save to a database
  // 2. Send a confirmation email via Resend/SendGrid/etc
  // 3. Add to a mailing list

  // For now, we just log and return success
  console.log(`[VIVO Waitlist] New signup: ${email} at ${new Date().toISOString()}`);

  return res.status(200).json({
    success: true,
    message: 'Thanks for signing up! Check your email for early access details.',
    email: email
  });
}
