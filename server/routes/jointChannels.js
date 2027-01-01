/**
 * Joint channels (`/api/joint-channels`). Every route answers 404 while JOINT_CHANNELS_ENABLED is not 'true'. A route
 * naming a channel also answers 404 to anyone the channel does not exist for (`joint_channel:access`); the finer
 * rules are in JointChannelService.
 */
const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { authenticateToken } = require('../middleware/auth');
const authorize = require('../middleware/authorize');
const { getLogger } = require('../middleware/requestContext');
const { writeAuditLog } = require('../utils/auditLog');
const { isJointChannelsEnabled } = require('../config/jointChannels');
const channels = require('../services/JointChannelService');

const router = express.Router();

router.use((req, res, next) => {
  if (!isJointChannelsEnabled()) return res.status(404).json({ error: 'Not found' });
  next();
});

const id = (name) => param(name).isInt({ min: 1 }).withMessage(`${name} must be a positive number`).toInt();
const teamId = (name) => body(name).isInt({ min: 1 }).withMessage('Choose an organisation').toInt();
const text = () =>
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 500 })
    .withMessage('The description can be at most 500 characters');

/** Validate, run, audit (after the change committed), and map service errors to their status. */
const handle = (work, { action, status = 200 } = {}) => async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg, errors: errors.array() });
  }
  try {
    const actor = await channels.getActor(req.user);
    const result = (await work(req, actor)) || {};
    if (action) {
      await writeAuditLog({
        userId: req.user.userId,
        action,
        resourceType: 'joint_channel',
        resourceId: Number(req.params.channelId || result.id) || null,
        details: { ...req.params, ...req.body }
      });
    }
    res.status(status).json(result);
  } catch (error) {
    if (error.name === 'JointChannelError') {
      return res.status(error.status).json({ error: error.message, ...error.extra });
    }
    getLogger().error({ err: error }, 'Joint channel request failed');
    res.status(500).json({ error: 'The joint channel request failed' });
  }
};

router.get('/', authenticateToken, authorize, handle((req, actor) => channels.overview(actor)));
router.get('/nav', authenticateToken, authorize, handle((req, actor) => channels.navState(actor)));
router.get('/options', authenticateToken, authorize, handle((req, actor) => channels.options(actor)));
router.get('/approvals', authenticateToken, authorize,
  handle(async (req, actor) => ({ approvals: await channels.listApprovals(actor) })));

router.post('/approvals/:invitationId/approve', authenticateToken, authorize,
  [id('invitationId'), teamId('organisationId')],
  handle((req, actor) => channels.approve(actor, req.params.invitationId, req.body.organisationId),
    { action: 'joint_channel.invitation_approve' }));
router.post('/approvals/:invitationId/decline', authenticateToken, authorize,
  [id('invitationId'), teamId('organisationId')],
  handle((req, actor) => channels.decline(actor, req.params.invitationId, req.body.organisationId),
    { action: 'joint_channel.invitation_decline' }));

router.post('/', authenticateToken, authorize, [
  body('name').isString().withMessage('Enter a channel name'),
  body('endsAt').isString().withMessage('Choose an end date'),
  text(),
  body('ownerTeamId').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('invite').isArray({ min: 1, max: 100 }).withMessage('Choose at least one organisation to share with'),
  body('invite.*').isInt({ min: 1 }).withMessage('Choose an organisation').toInt()
], handle((req, actor) => channels.create(actor, req.body), { action: 'joint_channel.create', status: 201 }));

router.get('/:channelId', authenticateToken, authorize, [id('channelId')],
  handle((req, actor) => channels.detail(actor, req.params.channelId)));
router.get('/:channelId/candidates', authenticateToken, authorize, [
  id('channelId'),
  query('organisationId').isInt({ min: 1 }).withMessage('Choose an organisation').toInt()
], handle((req, actor) => channels.candidates(actor, req.params.channelId, Number(req.query.organisationId))));

router.patch('/:channelId', authenticateToken, authorize, [
  id('channelId'),
  text(),
  body('endsAt').optional().isString()
], handle((req, actor) => channels.update(actor, req.params.channelId, req.body), { action: 'joint_channel.update' }));
router.post('/:channelId/end', authenticateToken, authorize, [id('channelId')],
  handle((req, actor) => channels.end(actor, req.params.channelId), { action: 'joint_channel.end' }));

router.post('/:channelId/invitations', authenticateToken, authorize, [id('channelId'), teamId('teamId')],
  handle((req, actor) => channels.invite(actor, req.params.channelId, req.body.teamId),
    { action: 'joint_channel.invite_organisation' }));
router.delete('/:channelId/invitations/:invitationId', authenticateToken, authorize, [id('channelId'), id('invitationId')],
  handle((req, actor) => channels.withdrawInvitation(actor, req.params.channelId, req.params.invitationId),
    { action: 'joint_channel.withdraw_invitation' }));

router.delete('/:channelId/organisations/:teamId', authenticateToken, authorize, [id('channelId'), id('teamId')],
  handle((req, actor) => channels.removeOrganisation(actor, req.params.channelId, req.params.teamId),
    { action: 'joint_channel.remove_organisation' }));

router.post('/:channelId/additions', authenticateToken, authorize, [
  id('channelId'),
  teamId('organisationId'),
  body('userId').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('teamId').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
  body('acknowledgePrivate').optional().isBoolean().toBoolean()
], handle((req, actor) => channels.addAddition(actor, req.params.channelId, req.body),
  { action: 'joint_channel.add_people', status: 201 }));
router.delete('/:channelId/additions/:additionId', authenticateToken, authorize, [id('channelId'), id('additionId')],
  handle((req, actor) => channels.removeAddition(actor, req.params.channelId, req.params.additionId),
    { action: 'joint_channel.remove_people' }));

module.exports = router;
