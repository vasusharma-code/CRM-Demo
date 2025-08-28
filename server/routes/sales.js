import express from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticate, authorize } from '../middleware/auth.js';
import multer from 'multer';
import path from 'path';

const router = express.Router();
const prisma = new PrismaClient();

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/proofs/');
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ 
  storage: storage,
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|pdf/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    
    if (mimetype && extname) {
      return cb(null, true);
    } else {
      cb(new Error('Only JPEG, PNG, and PDF files are allowed'));
    }
  },
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

// Apply authentication to all routes
router.use(authenticate);
router.use(authorize(['SALES']));

// Get assigned leads for sales user (include batch options for dropdown)
router.get('/leads', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;

    const batches = await prisma.batch.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true, name: true }
    });

    const [leads, total] = await Promise.all([
      prisma.lead.findMany({
        where: { assignedToId: req.user.id },
        include: {
          batch: { select: { id: true, name: true } },
          proofs: true
        },
        orderBy: [
          { assignedAt: 'desc' },
          { uploadDate: 'desc' }
        ],
        skip: (page - 1) * limit,
        take: limit
      }),
      prisma.lead.count({
        where: { assignedToId: req.user.id }
      })
    ]);

    // Attach batchOptions to each lead for dropdown
    const leadsWithBatchOptions = leads.map(lead => ({
      ...lead,
      batchOptions: batches
    }));

    res.json({
      leads: leadsWithBatchOptions,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Sales leads error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get daily lead count
router.get('/daily-count', async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    const dailyCount = await prisma.lead.count({
      where: {
        assignedToId: req.user.id,
        assignedAt: {
          gte: today
        }
      }
    });

    res.json({ count: dailyCount });
  } catch (error) {
    console.error('Daily count error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Update lead status and details
router.put('/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      status,
      comments,
      twelfthPCMMarks,
      twelfthEnglishMarks,
      twelfthYear,
      batchId,
      books,
      discount, // Add discount field
      followUp,
      leadType
    } = req.body;

    // Verify lead belongs to user
    const existingLead = await prisma.lead.findFirst({
      where: { id, assignedToId: req.user.id }
    });

    if (!existingLead) {
      return res.status(404).json({ error: 'Lead not found or not assigned to you' });
    }

    // Parse and validate fields safely
    let booksValue = null;
    if (books !== undefined && books !== null) {
      booksValue = books === true || books === 'true' || books === '1';
    }

    let discountValue = null;
    if (discount !== undefined && discount !== null) {
      discountValue = discount === true || discount === 'true' || discount === '1';
    }

    let followUpValue = null;
    if (followUp && followUp.trim() !== '') {
      const parsedDate = new Date(followUp);
      followUpValue = !isNaN(parsedDate.getTime()) ? parsedDate : null;
    }

    let yearValue = null;
    if (twelfthYear && twelfthYear !== '') {
      yearValue = parseInt(twelfthYear);
      if (isNaN(yearValue)) yearValue = null;
    }

    const updateData = {
      ...(status !== undefined && { status }),
      ...(comments !== undefined && { comments: comments || null }),
      ...(twelfthPCMMarks !== undefined && { twelfthPCMMarks: twelfthPCMMarks || null }),
      ...(twelfthEnglishMarks !== undefined && { twelfthEnglishMarks: twelfthEnglishMarks || null }),
      ...(twelfthYear !== undefined && { twelfthYear: yearValue }),
      ...(books !== undefined && { books: booksValue }),
      ...(discount !== undefined && { discount: discountValue }), // Add discount
      ...(followUp !== undefined && { followUp: followUpValue }),
      ...(leadType !== undefined && { leadType }),
      ...(status === 'SUCCESS' && { closedAt: new Date() })
    };

    // Handle batch relation updates safely
    if (batchId !== undefined) {
      if (batchId && batchId.trim() !== '') {
        updateData.batch = { connect: { id: batchId } };
      } else {
        updateData.batch = { disconnect: true };
      }
    }

    const lead = await prisma.lead.update({
      where: { id },
      data: updateData,
      include: {
        batch: { select: { id: true, name: true, batchPrice: true, bookPrice: true } }, // Include prices
        proofs: true
      }
    });

    await prisma.activity.create({
      data: {
        type: 'STATUS_CHANGED',
        description: `Lead ${lead.name} updated by sales`,
        leadId: lead.id,
        userId: req.user.id
      }
    });

    res.json(lead);
  } catch (error) {
    console.error('Update lead error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Upload proof for lead
router.post('/leads/:id/proof', upload.single('proof'), async (req, res) => {
  try {
    const { id } = req.params;
    const { proofType, hasDiscount } = req.body;
    
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Verify lead belongs to user
    const existingLead = await prisma.lead.findFirst({
      where: { id, assignedToId: req.user.id }
    });

    if (!existingLead) {
      return res.status(404).json({ error: 'Lead not found or not assigned to you' });
    }

    const proof = await prisma.proof.create({
      data: {
        leadId: id,
        fileName: req.file.originalname,
        filePath: req.file.path,
        fileType: req.file.mimetype,
        proofType: proofType || 'SCREENSHOT'
      }
    });

    // Update lead with discount info if provided
    let leadUpdateData = {};
    if (hasDiscount !== undefined) {
      leadUpdateData.hasDiscount = hasDiscount === 'true';
    }

    // If lead was marked as fake, reset status so it reappears in accounts dashboard
    if (existingLead.isFake) {
      leadUpdateData.isFake = false;
      leadUpdateData.accountStatus = 'PENDING';
      leadUpdateData.fakeReason = null;
    }

    if (Object.keys(leadUpdateData).length > 0) {
      await prisma.lead.update({
        where: { id },
        data: leadUpdateData
      });
    }

    await prisma.activity.create({
      data: {
        type: 'PROOF_UPLOADED',
        description: `Proof uploaded for lead ${existingLead.name}`,
        leadId: id,
        userId: req.user.id
      }
    });

    res.json(proof);
  } catch (error) {
    console.error('Upload proof error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Close lead with success
router.post('/leads/:id/close-success', async (req, res) => {
  try {
    const { id } = req.params;
    
    // Verify lead belongs to user
    const existingLead = await prisma.lead.findFirst({
      where: { id, assignedToId: req.user.id }
    });

    if (!existingLead) {
      return res.status(404).json({ error: 'Lead not found or not assigned to you' });
    }

    const lead = await prisma.lead.update({
      where: { id },
      data: { 
        status: 'SUCCESS',
        closedAt: new Date(),
        accountStatus: 'PENDING',
        opsStatus: 'PENDING'
      },
      include: {
        batch: {
          select: { id: true, name: true }
        },
        proofs: true
      }
    });

    await prisma.activity.create({
      data: {
        type: 'STATUS_CHANGED',
        description: `Lead ${lead.name} closed as success`,
        leadId: id,
        userId: req.user.id
      }
    });

    res.json(lead);
  } catch (error) {
    console.error('Close success error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;